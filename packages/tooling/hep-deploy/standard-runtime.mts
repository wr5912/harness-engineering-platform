import { assertStandardRuntimeDependencies, platformMcpServerPackages, type PackagedDependencySources } from './agent/dependencies.mts'
import { expectedImage, inspectImage, inspectImageArchive, loadImageArchive, verifySharedRuntimeImage } from './image.mts'
import { imageArchiveInspection } from './image-archive.mts'
import { run } from './fsutil.mts'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pythonDependencyQuery, readRuntimeDependencyProbeReceipt, runtimeProbeCommand, verifyPythonDependencyObservations } from '../../runtime/hep-business-runtime/adapter/python-dependency-probe.mts'
import { readDshSourceLock } from '../../host/hep-context/contracts/source-lock.ts'
import { runDockerProbe } from '../../host/hep-context/contracts/docker-probe.ts'
import type { Arch } from './manifest.mts'

export type RuntimeDependencyContract = ReturnType<typeof assertStandardRuntimeDependencies>

function pythonRequirements(contract: RuntimeDependencyContract) {
  return contract.agentReports?.some(agent => agent.python.length) ? contract.python : []
}

/** 在镜像自己的 Node/Python 中执行，禁止用宿主依赖或联网安装掩盖缺失。 */
export function runtimeDependencyProbe(contract: RuntimeDependencyContract, dshVersion?: string) {
  return `import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
${runtimeProbeCommand}
${dshVersion ? readFileSync(new URL('../../runtime/hep-business-runtime/adapter/dsh-native-prebuilds.mjs', import.meta.url), 'utf8') : ''}
const contract = ${JSON.stringify(contract)};
const runtime = '/opt/dsh-standalone';
const dependencyRoot = runtime + '/dependencies';
const nodeModules = dependencyRoot + '/node_modules/';
const node = Object.create(null);
for (const [name, expected] of Object.entries(contract.node)) {
  const actual = JSON.parse(readFileSync(nodeModules + name + '/package.json', 'utf8')).version;
  if (!contract.reuseDefault && actual !== expected) throw new Error(name + ': expected ' + expected + ', got ' + actual);
  node[name] = actual;
}
for (const specifier of contract.imports) await import(specifier);
if (!contract.reuseDefault) {
  const installed = check('npm', ['ls', '--omit=dev', '--all', '--parseable', '--prefix', dependencyRoot]).trim().split('\\n');
  for (const name of ${JSON.stringify(platformMcpServerPackages)}) {
    if (installed.some(path => path.endsWith('/node_modules/' + name))) throw new Error('共享标准 Runtime 扩展依赖树不允许包含 MCP 服务端依赖：' + name);
  }
  const nativeStore = readdirSync('/opt/dsh/node_modules/.pnpm');
  for (const name of ['@modelcontextprotocol/node', '@modelcontextprotocol/server-everything', '@modelcontextprotocol/server-filesystem']) {
    if (nativeStore.some(entry => entry.startsWith(name.replace('/', '+') + '@'))) {
      throw new Error('共享标准 Runtime 的原生 DSH 不允许包含 MCP 服务端测试依赖：' + name);
    }
  }
}
${!contract.reuseDefault && pythonRequirements(contract).length ? "check('python3', ['-m', 'pip', 'check']);" : ''}
${pythonDependencyQuery(pythonRequirements(contract))}
if (${JSON.stringify(Boolean(dshVersion))}) {
  assertDshNativePrebuilds('/opt/dsh', process.arch, { load: true });
  const version = check(process.execPath, ['/opt/dsh/apps/cli/lib/bin.js', '--version']).trim();
  if (version !== ${JSON.stringify(dshVersion ?? '')}) throw new Error('DSH CLI version: ' + version + ', expected ' + ${JSON.stringify(dshVersion ?? '')});
  check('chromium', ['--version']);
}
createRequire('/opt/dsh/apps/cli/package.json').resolve('@deepseek-ai/dsh-sdk-client');
console.log(JSON.stringify({ status: 'passed', agents: contract.agents, node, imports: contract.imports, python: contract.python, pythonObservations }));
`
}

function requirePublishedRuntimePins(contract: RuntimeDependencyContract, pins: Record<string, string>) {
  const requirements: Record<string, string | string[]> = contract.node
  for (const [name, version] of Object.entries(pins)) {
    if (!contract.reuseDefault) {
      if (requirements[name] !== version) throw new Error(`发布插件锁定的依赖与标准 Runtime 锁不同：${name}@${version}`)
      continue
    }
    const known = requirements[name]
    requirements[name] = [...new Set([...(Array.isArray(known) ? known : []), version])]
  }
}

function localProbeImage(info: ReturnType<typeof inspectImage>, arch: Arch, archive?: string, fingerprint?: string) {
  if (!archive) return info
  let available = false
  try { available = inspectImage(info.id).id === info.id } catch { /* 归档可在打包机导入后断网验证。 */ }
  const loaded = available ? info : loadImageArchive(archive, { id: info.id, arch, fingerprint })
  const problems = verifySharedRuntimeImage(loaded, { arch, fingerprint, id: info.id })
  if (problems.length) throw new Error(problems.join('；'))
  return loaded
}

export function runtimePreparation() {
  return { inspect: imageArchiveInspection(), probes: new Map<string, string>() }
}

/** 独立入口重新核验原件。准备阶段内可复用经过实际运行的同输入探测。 */
export function assertStandardRuntimeImage(programRoot: string, assetRoot: string | undefined, arch: Arch,
  image: { id?: string; tag?: string; archive?: string; reuseDefault?: boolean; publishedRuntime?: Record<string, string>;
    packagedSources?: PackagedDependencySources }, source?: string, preparation?: ReturnType<typeof runtimePreparation>) {
  if (!assetRoot) throw new Error('打包标准 Runtime 必须提供数据根以定位业务仓')
  const reference = image.tag || (image.id || image.archive ? '' : expectedImage(programRoot, arch).tag)
  const readArchive = preparation?.inspect ?? inspectImageArchive
  const candidate = image.archive ? readArchive(image.archive, reference, arch) : inspectImage(image.id || reference)
  const contract = assertStandardRuntimeDependencies(programRoot, assetRoot, { source, arch, reuseDefault: image.reuseDefault,
    packagedSources: image.packagedSources })
  if (image.publishedRuntime) requirePublishedRuntimePins(contract, image.publishedRuntime)
  const fingerprint = image.reuseDefault ? undefined : expectedImage(programRoot, arch).fingerprint
  const problems = verifySharedRuntimeImage(candidate, { arch, fingerprint, id: image.id })
  if (problems.length) throw new Error(`标准 Runtime 校验失败：${problems.join('；')}`)
  const info = localProbeImage(candidate, arch, image.archive, fingerprint)
  const dsh = readDshSourceLock(programRoot).cli_version
  const key = JSON.stringify([info.id, arch, dsh, contract.reuseDefault, contract.node, contract.imports, pythonRequirements(contract)])
  const cached = preparation?.probes.get(key)
  if (cached !== undefined) console.error(`复用本阶段标准 Runtime 断网探测：${info.id}`)
  const output = cached ?? probeImage(assetRoot, info.id, arch, contract, dsh)
  const { pythonObservations, ...receipt } = readRuntimeDependencyProbeReceipt(output)
  if (receipt.status !== 'passed') throw new Error('镜像未返回依赖校验成功回执')
  const pythonProbe = verifyPythonDependencyObservations(pythonRequirements(contract), pythonObservations)
  if (image.reuseDefault) assertInstalledRanges(programRoot, contract.node as Record<string, string[]>, receipt.node)
  preparation?.probes.set(key, output)
  if (cached === undefined) console.error(`标准 Runtime 全部业务依赖校验通过（${contract.agents.length} 个 Harness）`)
  return { image: info.id, fingerprint: info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'], ...receipt,
    agents: contract.agents, python: contract.python, pythonProbe, scope: contract.scope, agentReports: contract.agentReports,
    ...(image.publishedRuntime && { publishedRuntime: image.publishedRuntime }) }
}

function probeImage(dataRoot: string, id: string, arch: Arch, contract: RuntimeDependencyContract, dsh?: string) {
  console.error(`标准 Runtime 依赖校验：${contract.agents.length} 个业务 Harness；镜像 ${id}；禁用网络`)
  // 工作目录保证 ESM 从标准 Runtime 解析依赖，标准输入支持本地和远程 Docker。
  return runDockerProbe(dataRoot, ['--pull', 'never', '--interactive', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m', '--env', 'npm_config_cache=/tmp/npm', '--env', 'PYTHONDONTWRITEBYTECODE=1', '--platform', `linux/${arch}`,
    '--workdir', '/opt/dsh-standalone', '--entrypoint', 'node', id, '--input-type=module', '-'],
    args => run('docker', args, { input: runtimeDependencyProbe(contract, dsh), timeout: contract.reuseDefault ? 120_000 : 0 }))
}

function assertInstalledRanges(programRoot: string, declared: Record<string, string[]>, installed?: Record<string, string>) {
  const { satisfies } = createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('semver')
  for (const [name, ranges] of Object.entries(declared)) {
    const actual = installed?.[name]
    if (typeof actual !== 'string' || ranges.some(range => !satisfies(actual, range, { includePrerelease: true }))) {
      throw new Error(`${name} 的运行版本 ${actual ?? '缺失'} 不满足 ${ranges.join('、') || '镜像依赖要求'}`)
    }
  }
}
