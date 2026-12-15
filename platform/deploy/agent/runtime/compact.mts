import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { parseEnv } from 'node:util'
import { workspaceLocalPath } from '../../../paths.mts'
import type { RuntimeBundleOptions } from './index.mts'
import { DEFAULT_INSTANCE_START } from '../../../env/schema.mts'
import { standaloneAdapterFiles } from '../../../../runtime/adapters/dsh-container/runtime-role.mts'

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

export function writeRuntimeEntrypoint(staging: string, programRoot: string, arch: 'amd64' | 'arm64') {
  mkdirSync(join(staging, 'runtime/node/bin'), { recursive: true })
  const node = join(staging, 'runtime/node/bin/node')
  copyFileSync(nodeForTarget(programRoot, arch), node)
  chmodSync(node, 0o755)
  const { buildSync } = createRequire(join(programRoot, 'platform/plugin/package.json'))('esbuild')
  const source = join(programRoot, 'runtime/adapters/dsh-container/dsh-dev.mts')
  copyFileSync(join(programRoot, 'runtime/adapters/dsh-container/runtime-environment.mts'), join(staging, 'runtime/runtime-environment.mts'))
  buildSync({ entryPoints: [source], bundle: true, platform: 'node', target: 'node24', format: 'esm',
    outfile: join(staging, 'runtime/dsh-dev.mjs'),
    banner: { js: "import { createRequire as createBuiltRequire } from 'node:module'; const require = createBuiltRequire(import.meta.url);" },
  })
  writeFileSync(join(staging, 'dsh-dev'), '#!/bin/sh\nset -eu\nroot=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)\nexec "$root/runtime/node/bin/node" "$root/runtime/dsh-dev.mjs" --standalone-root "$root" "$@"\n', { mode: 0o755 })
  chmodSync(join(staging, 'dsh-dev'), 0o755)
}

export function copyStandaloneAdapter(staging: string, programRoot: string) {
  const adapter = join(staging, 'runtime/standalone-adapter')
  mkdirSync(adapter, { recursive: true })
  for (const file of standaloneAdapterFiles) copyFileSync(join(programRoot, 'platform/plugin/lib', file), join(adapter, file))
}

/** 独立入口和预构建适配器随包交付，基础运行环境使用平台的标准镜像。 */
export async function writeCompactRuntime(staging: string, options: RuntimeBundleOptions) {
  if (!options.programRoot) throw new Error('运行包需要明确的平台程序根')
  if (!options.imageId) throw new Error('独立运行包缺少不可变 Runtime Image ID')
  mkdirSync(join(staging, 'config/seed'), { recursive: true, mode: 0o700 })
  writeRuntimeEntrypoint(staging, options.programRoot, options.arch)
  copyStandaloneAdapter(staging, options.programRoot)
  copyFileSync(join(options.programRoot, 'platform/deploy/agent/runtime/config.README.md'), join(staging, 'config/README.md'))
  writeFileSync(join(staging, 'config/deployment.env'), `# 修改后运行 ./dsh-dev up --replace；首次启动自动导入随包镜像。\nAGENT_ID=${options.agentId}\nAGENT_ARCH=${options.arch}\nAGENT_PROFILE=${options.profile ?? 'web'}\nIMAGE_TAG=${options.imageTag}\nIMAGE_ID=${options.imageId}\nIMAGE_FINGERPRINT=${options.imageFingerprint ?? ''}\n# AGENT_PORT=${DEFAULT_INSTANCE_START}\n# AGENT_HOST=192.168.1.10\n# AGENT_HARNESS_ROOT=/absolute/path/to/harness\n# AGENT_UID=1000\n# AGENT_GID=1000\n# COMPOSE_PROJECT_NAME=hep-agent-${options.agentId}\n# HTTP_PROXY=http://host.docker.internal:7897\n# HTTPS_PROXY=http://host.docker.internal:7897\n# NO_PROXY=localhost,127.0.0.1,host.docker.internal\n`)
  const harness = options.harnessRoot ?? join(staging, 'harness')
  const environmentTemplate = [join(harness, 'deployment.env.example'), join(harness, 'dsh/workspace/deployment.env.example')].find(existsSync)
  if (environmentTemplate) appendFileSync(join(staging, 'config/deployment.env'), '\n# 业务 Harness 公开环境配置\n' + readFileSync(environmentTemplate, 'utf8').trimEnd() + '\n')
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
  if (deployment.AGENT_ARCH !== options.arch || deployment.IMAGE_ID !== options.imageId
    || deployment.IMAGE_FINGERPRINT !== (options.imageFingerprint ?? '')) {
    throw new Error('公开部署环境不能改变平台标准 Runtime 的架构、Image ID 或构建指纹')
  }
}


function deploymentEnvValue(value: string): string {
  // 同一文件由原生 Compose env_file 和 Node parseEnv 读取。
  if (/[\0\r\n']/.test(value)) throw new Error('公开部署参数须为不含单引号的单行值；URL 中的特殊字符请按 URI 编码')
  return `'${value}'`
}
