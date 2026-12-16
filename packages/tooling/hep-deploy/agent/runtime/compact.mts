import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { parseEnv } from 'node:util'
import { workspaceLocalPath } from '../../../../host/hep-context/contracts/paths.ts'
import { platformPluginTypeSources, selectedNativePlugins } from '../../../../host/hep-context/contracts/plugin-catalog.ts'
import type { RuntimeBundleOptions } from './index.mts'
import { DEFAULT_INSTANCE_START } from '../../../../host/hep-context/contracts/environment-schema.ts'
import { mcpImplementationFiles } from '../../../../host/hep-mcp/contracts/implementation-files.ts'
import { buildBusinessNode } from '../../build/business-packages.mts'
import { describeStandaloneSdkAdapter, standaloneSdkAdapterPath, standaloneSdkAdapterSourceFiles,
  standaloneSdkBootstrapFile, standaloneSdkControlPackageDirectory, standaloneSdkControlPackageFiles,
} from '../../../../runtime/hep-business-runtime/adapter/standalone-sdk-adapter.mts'

import { stageStandalone } from '../../../../runtime/hep-business-runtime/adapter/stage-standalone.mts'
import { standaloneRuntimeAdapterDigest, standaloneRuntimeAdapterPath } from '../../../../runtime/hep-business-runtime/adapter/standalone-runtime-adapter.mts'

export function nodeForTarget(programRoot: string, arch: 'amd64' | 'arm64') {
  if ((arch === 'amd64' ? 'x64' : 'arm64') === process.arch) return process.execPath
  const node = workspaceLocalPath(programRoot, 'deploy-platform-assets', arch, 'node/bin/node')
  if (!existsSync(node)) throw new Error('缺少 ' + arch + ' 离线 Node，请在目标架构准备运行资源')
  const header = Buffer.alloc(20)
  const file = openSync(node, 'r')
  try {
    if (readSync(file, header) !== header.length || !header.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70]))
      || header.readUInt16LE(18) !== (arch === 'amd64' ? 62 : 183)) throw new Error('离线 Node 架构不匹配：' + node)
  } finally { closeSync(file) }
  return node
}

function writeSdkControlPackage(programRoot: string, directory: string, compiler: (options: object) => void) {
  const [node] = selectedNativePlugins(programRoot, node => node.id === 'R02')
  if (!node) throw new Error('当前原生插件目录缺少 R02')
  const sources = new Map([
    ['package.json', `${node.directory}/package.json`],
    ...node.entries.map(({ output, source }) => [output.slice(node.directory.length + 1), source] as const),
    ...node.sourceContracts.map(({ source }) => [source.slice(node.directory.length + 1), source] as const),
  ])
  const destination = join(directory, standaloneSdkControlPackageDirectory)
  for (const name of standaloneSdkControlPackageFiles) {
    const source = sources.get(name)
    if (!source) throw new Error('R02 缺少独立 SDK 所需的公开制品：' + name)
    const file = join(destination, name)
    mkdirSync(dirname(file), { recursive: true })
    if (name.endsWith('.js')) buildBusinessNode(programRoot, compiler, join(programRoot, source), file)
    else copyFileSync(join(programRoot, source), file)
    chmodSync(file, 0o644)
  }
}

export function writeRuntimeEntrypoint(staging: string, programRoot: string, arch: 'amd64' | 'arm64', profile?: 'web' | 'sdk') {
  mkdirSync(join(staging, 'runtime/node/bin'), { recursive: true })
  const node = join(staging, 'runtime/node/bin/node')
  copyFileSync(nodeForTarget(programRoot, arch), node)
  chmodSync(node, 0o755)
  const { buildSync } = createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('esbuild')
  const publicSources: Record<string, string[]> = platformPluginTypeSources(programRoot)
  const alias = Object.fromEntries(Object.entries(publicSources).map(([name, sources]) => [name, sources[0]]))
  const build = (options: object) => buildSync({ ...options, absWorkingDir: programRoot, alias })
  const define: Record<string, string> = {}
  if (profile === 'sdk') {
    const digest = createHash('sha256')
    for (const file of mcpImplementationFiles(programRoot)) digest.update(file).update('\0').update(readFileSync(join(programRoot, file)))
    define.__PLATFORM_MCP_IMPLEMENTATION_DIGEST__ = JSON.stringify(digest.digest('hex'))
  }
  const source = join(programRoot, 'packages/runtime/hep-business-runtime/adapter')
  copyFileSync(join(source, 'runtime-environment.mts'), join(staging, 'runtime/runtime-environment.mts'))
  build({ entryPoints: [join(source, 'dsh-dev.mts')], bundle: true, platform: 'node', target: 'node24', format: 'esm',
    outfile: join(staging, 'runtime/dsh-dev.mjs'), define,
    banner: { js: "import { createRequire as createBuiltRequire } from 'node:module'; const require = createBuiltRequire(import.meta.url);" },
  })
  writeFileSync(join(staging, 'dsh-dev'), '#!/bin/sh\nset -eu\nroot=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)\nexec "$root/runtime/node/bin/node" "$root/runtime/dsh-dev.mjs" --standalone-root "$root" "$@"\n', { mode: 0o755 })
  chmodSync(join(staging, 'dsh-dev'), 0o755)
  if (profile === 'sdk') {
    const directory = join(staging, standaloneSdkAdapterPath)
    mkdirSync(directory, { mode: 0o755 })
    chmodSync(directory, 0o755)
    execFileSync(process.execPath, [join(programRoot, 'packages/tooling/hep-deploy/build/runtime-bundles.mts'), 'standalone-bootstrap', '--out-dir', directory])
    for (const name of standaloneSdkAdapterSourceFiles) {
      const file = join(directory, name)
      copyFileSync(join(source, name), file)
      chmodSync(file, 0o644)
    }
    chmodSync(join(directory, standaloneSdkBootstrapFile), 0o644)
    writeSdkControlPackage(programRoot, directory, buildSync)
    return describeStandaloneSdkAdapter(directory)
  }
}

/** SDK 调用适配随归档交付，标准镜像继续提供原生 DSH 和运行依赖。 */
export async function writeCompactRuntime(staging: string, options: RuntimeBundleOptions) {
  if (!options.programRoot) throw new Error('运行包需要明确的平台程序根')
  if (!options.imageId) throw new Error('独立运行包缺少不可变 Runtime Image ID')
  mkdirSync(join(staging, 'config/seed'), { recursive: true, mode: 0o700 })
  const sdkAdapter = writeRuntimeEntrypoint(staging, options.programRoot, options.arch, options.profile)
  const runtimeAdapter = join(staging, standaloneRuntimeAdapterPath)
  stageStandalone(runtimeAdapter, options.programRoot)
  copyFileSync(join(options.programRoot, 'packages/tooling/hep-deploy/agent/runtime/config.README.md'), join(staging, 'config/README.md'))
  writeFileSync(join(staging, 'config/deployment.env'), `# 修改后运行 ./dsh-dev up --replace；首次启动自动导入随包镜像。\nAGENT_ID=${options.agentId}\nAGENT_ARCH=${options.arch}\nAGENT_PROFILE=${options.profile ?? 'web'}\nIMAGE_TAG=${options.imageTag}\nIMAGE_ID=${options.imageId}\nIMAGE_FINGERPRINT=${options.imageFingerprint ?? ''}\n# AGENT_PORT=${DEFAULT_INSTANCE_START}\n# AGENT_HOST=192.168.1.10\n# AGENT_HARNESS_ROOT=/absolute/path/to/harness\n# AGENT_UID=1000\n# AGENT_GID=1000\n# COMPOSE_PROJECT_NAME=hep-agent-${options.agentId}\n# HTTP_PROXY=http://host.docker.internal:7897\n# HTTPS_PROXY=http://host.docker.internal:7897\n# NO_PROXY=localhost,127.0.0.1,host.docker.internal\n`)
  const environmentTemplate = join(options.harnessRoot ?? join(staging, 'harness'), 'dsh/workspace/deployment.env.example')
  if (existsSync(environmentTemplate)) appendFileSync(join(staging, 'config/deployment.env'), '\n# 业务 Harness 公开环境配置\n' + readFileSync(environmentTemplate, 'utf8').trimEnd() + '\n')
  if (Object.keys(options.runtimeEnvironment ?? {}).length) {
    const file = join(staging, 'config/deployment.env')
    let content = readFileSync(file, 'utf8')
    for (const [name, value] of Object.entries(options.runtimeEnvironment!)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('公开部署环境变量名称无效')
      const line = `${name}=${deploymentEnvValue(value)}`, pattern = new RegExp(`^${name}=.*$`, 'm')
      content = pattern.test(content) ? content.replace(pattern, () => line) : content.trimEnd() + `\n${line}\n`
    }
    writeFileSync(file, content, { mode: 0o600 })
  }
  const deployment = parseEnv(readFileSync(join(staging, 'config/deployment.env'), 'utf8'))
  if (deployment.AGENT_ID !== options.agentId || deployment.AGENT_PROFILE !== (options.profile ?? 'web')) {
    throw new Error('公开部署环境不能改变独立包的 AGENT_ID 或 AGENT_PROFILE')
  }
  return { sdkAdapter, runtimeAdapterSha256: standaloneRuntimeAdapterDigest(runtimeAdapter) }
}


function deploymentEnvValue(value: string): string {
  // 同一文件由原生 Compose env_file 和 Node parseEnv 读取。
  if (/[\0\r\n']/.test(value)) throw new Error('公开部署参数须为不含单引号的单行值；URL 中的特殊字符请按 URI 编码')
  return `'${value}'`
}
