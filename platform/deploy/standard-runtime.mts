import { assertStandardRuntimeDependencies, platformMcpServerPackages } from './agent/dependencies.mts'
import { expectedImage, inspectImage, inspectImageArchive, loadImageArchive, verifyImageInfo } from './image.mts'
import { run } from './fsutil.mts'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pythonRuntimeProbe } from '../../runtime/adapters/dsh-container/standard-dependencies.mts'
import { readDshSourceLock } from '../../runtime/adapters/dsh-container/source-lock.mts'
import type { Arch } from './manifest.mts'
import { managedExcludedDependencies, readRuntimeRole, runtimeRoleLabel, standaloneNativeHomeVersion, standaloneRuntimeManifest } from '../../runtime/adapters/dsh-container/runtime-role.mts'
import type { RuntimeRole } from '../../runtime/adapters/dsh-container/runtime-role.mts'

export type RuntimeDependencyContract = ReturnType<typeof assertStandardRuntimeDependencies>

/** 在镜像自己的 Node/Python 中执行，禁止用宿主依赖或联网安装掩盖缺失。 */
export function runtimeDependencyProbe(contract: RuntimeDependencyContract, dshVersion?: string, nativeHome = false) {
  return `import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const contract = ${JSON.stringify(contract)};
const runtime = '/opt/dsh-standalone';
const dependencyRoot = runtime + '/dependencies';
const nodeModules = dependencyRoot + '/node_modules/';
const runtimeManifest = ${JSON.stringify(standaloneRuntimeManifest)};
if (${nativeHome} && (!existsSync(runtimeManifest) || JSON.parse(readFileSync(runtimeManifest, 'utf8')).nativeHarnessHome !== ${standaloneNativeHomeVersion})) {
  console.error('标准 Runtime 尚未包含原生 DSH HOME 独立运行适配器');
  process.exit(1);
}
if (contract.role === 'managed') {
  for (const name of ${JSON.stringify([...managedExcludedDependencies, 'hono', 'playwright'])}) {
    if (existsSync(nodeModules + name + '/package.json')) throw new Error(name + ': unexpected platform dependency in managed Runtime');
  }
  if (existsSync('/usr/bin/chromium') || existsSync(runtime + '/standalone-plugin.js')) {
    throw new Error('standalone browser or group server found in managed Runtime');
  }
}
const node = Object.create(null);
for (const [name, expected] of Object.entries(contract.node)) {
  const actual = JSON.parse(readFileSync(nodeModules + name + '/package.json', 'utf8')).version;
  if (!contract.reuseDefault && actual !== expected) throw new Error(name + ': expected ' + expected + ', got ' + actual);
  node[name] = actual;
}
for (const specifier of contract.imports) await import(specifier);
const check = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(command + ': ' + (result.error?.message || result.stderr || result.stdout));
  return result.stdout;
};
if (contract.reuseDefault) {
  const version = check(process.execPath, ['/opt/dsh/apps/cli/lib/bin.js', '--version']).trim();
  if (version !== ${JSON.stringify(dshVersion)}) throw new Error('DSH CLI version: ' + version + ', expected ' + ${JSON.stringify(dshVersion)});
  for (const entry of ['standalone-bootstrap.js', 'standalone-plugin.js', 'sdk-runner.mts']) {
    check(process.execPath, ['--check', runtime + '/' + entry]);
  }
  check('python3', ['--version']);
  check('chromium', ['--version']);
} else {
  const installed = check('npm', ['ls', '--omit=dev', '--all', '--parseable', '--prefix', dependencyRoot]).trim().split('\\n');
  for (const name of ${JSON.stringify(platformMcpServerPackages)}) {
    if (contract.role === 'managed' && installed.some(path => path.endsWith('/node_modules/' + name))) throw new Error('共享标准 Runtime 不允许包含 MCP 服务端依赖：' + name);
  }
  const nativeStore = readdirSync('/opt/dsh/node_modules/.pnpm');
  // @modelcontextprotocol/server 是 DSH 官方可选 cua-mcp 的原生运行依赖。
  for (const name of ['@modelcontextprotocol/node', '@modelcontextprotocol/server-everything', '@modelcontextprotocol/server-filesystem']) {
    if (nativeStore.some(entry => entry.startsWith(name.replace('/', '+') + '@'))) {
      throw new Error('共享标准 Runtime 的原生 DSH 不允许包含 MCP 服务端测试依赖：' + name);
    }
  }
  check('python3', ['-m', 'pip', 'check']);
}
if (contract.python.length) check('python3', ['-c', ${JSON.stringify(pythonRuntimeProbe)}, JSON.stringify(contract.python)]);
console.log(JSON.stringify({ status: 'passed', agents: contract.agents, node, imports: contract.imports, python: contract.python }));
`
}

/** 每次调用都执行；包括已有归档、缓存镜像和直接 pack 入口，不存在跳过选项。 */
export function assertStandardRuntimeImage(programRoot: string, assetRoot: string | undefined, arch: Arch, image: { id?: string; tag?: string; archive?: string; role?: RuntimeRole; reuseDefault?: boolean; nativeHome?: boolean }, source?: string) {
  if (!assetRoot) throw new Error('打包标准 Runtime 必须提供数据根以定位业务仓')
  const reference = image.tag || (image.id || image.archive ? '' : expectedImage(programRoot, arch, process.env, image.role).tag)
  let info = image.archive ? inspectImageArchive(image.archive, reference, arch) : inspectImage(image.id || reference)
  const roleLabel = info.labels?.[runtimeRoleLabel]
  const role = readRuntimeRole(roleLabel)
  if (image.role && role !== image.role && !(image.reuseDefault && !roleLabel)) throw new Error(`标准 Runtime 用途应为 ${image.role}，实际为 ${role}`)
  const contract = assertStandardRuntimeDependencies(programRoot, assetRoot, { source, arch, role, reuseDefault: image.reuseDefault })
  const fingerprint = image.reuseDefault ? undefined : expectedImage(programRoot, arch, process.env, role).fingerprint
  const problems = verifyImageInfo(info, { arch, fingerprint, id: image.id })
  if (problems.length) throw new Error(`标准 Runtime 校验失败：${problems.join('；')}`)
  if (image.archive) {
    const archiveId = info.id
    let available = false
    try { available = inspectImage(info.id).id === info.id } catch { /* 在打包机导入归档进行真实离线验证。 */ }
    if (!available) info = loadImageArchive(image.archive, { id: info.id, arch, fingerprint })
    const loadedProblems = verifyImageInfo(info, { arch, fingerprint, id: archiveId })
    if (loadedProblems.length) throw new Error(loadedProblems.join('；'))
  }
  console.error(`标准 Runtime 依赖校验：${contract.agents.length} 个业务 Harness；镜像 ${info.id}；禁用网络`)
  // 工作目录保证 ESM 从标准 Runtime 解析依赖，标准输入支持本地和远程 Docker。
  const output = run('docker', ['run', '--pull', 'never', '--rm', '--interactive', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m', '--env', 'npm_config_cache=/tmp/npm', '--env', 'PYTHONDONTWRITEBYTECODE=1', '--platform', `linux/${arch}`,
    '--workdir', '/opt/dsh-standalone', '--entrypoint', 'node', info.id, '--input-type=module', '-'],
    { input: runtimeDependencyProbe(contract, image.reuseDefault ? readDshSourceLock(programRoot).cli_version : undefined, image.nativeHome), timeout: image.reuseDefault ? 120_000 : 0 })
  const receipt = JSON.parse(output.trim().split('\n').at(-1)!)
  if (receipt.status !== 'passed') throw new Error('镜像未返回依赖校验成功回执')
  if (image.reuseDefault) assertInstalledRanges(programRoot, contract.node as Record<string, string[]>, receipt.node)
  console.error(`标准 Runtime 全部业务依赖校验通过（${contract.agents.length} 个 Harness）`)
  return { image: info.id, fingerprint: info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'], ...receipt, role: image.role ?? role, scope: contract.scope, agentReports: contract.agentReports }
}

function assertInstalledRanges(programRoot: string, declared: Record<string, string[]>, installed?: Record<string, string>) {
  const { satisfies } = createRequire(join(programRoot, 'platform/plugin/package.json'))('semver')
  for (const [name, ranges] of Object.entries(declared)) {
    const actual = installed?.[name]
    if (typeof actual !== 'string' || ranges.some(range => !satisfies(actual, range, { includePrerelease: true }))) {
      throw new Error(`${name} 的运行版本 ${actual ?? '缺失'} 不满足 ${ranges.join('、') || '镜像依赖要求'}`)
    }
  }
}
