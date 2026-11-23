import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertStandardRuntimeDependencies } from './agent/dependencies.mts'
import { expectedImage, inspectImage, inspectImageArchive, loadImageArchive, verifyImageInfo } from './image.mts'
import { run } from './fsutil.mts'
import type { Arch } from './manifest.mts'
import { managedExcludedDependencies, readRuntimeRole, runtimeRoleLabel } from '../../runtime/adapters/dsh-container/runtime-role.mts'
import type { RuntimeRole } from '../../runtime/adapters/dsh-container/runtime-role.mts'

export type RuntimeDependencyContract = ReturnType<typeof assertStandardRuntimeDependencies>

/** 在镜像自己的 Node/Python 中执行，禁止用宿主依赖或联网安装掩盖缺失。 */
export function runtimeDependencyProbe(contract: RuntimeDependencyContract) {
  return `import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const contract = ${JSON.stringify(contract)};
const runtime = '/opt/dsh-standalone';
const nodeModules = runtime + '/dependencies/node_modules/';
if (contract.role === 'managed') {
  for (const name of ${JSON.stringify([...managedExcludedDependencies, 'hono', 'playwright'])}) {
    if (existsSync(nodeModules + name + '/package.json')) throw new Error(name + ': unexpected platform dependency in managed Runtime');
  }
  if (existsSync('/usr/bin/chromium') || existsSync(runtime + '/standalone-plugin.js')) {
    throw new Error('standalone browser or group server found in managed Runtime');
  }
}
for (const [name, expected] of Object.entries(contract.node)) {
  const actual = JSON.parse(readFileSync(nodeModules + name + '/package.json', 'utf8')).version;
  if (actual !== expected) throw new Error(name + ': expected ' + expected + ', got ' + actual);
}
for (const specifier of contract.imports) await import(specifier);
const check = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(command + ': ' + (result.error?.message || result.stderr || result.stdout));
};
check('npm', ['ls', '--omit=dev', '--all', '--prefix', '/opt/dsh-standalone/dependencies']);
check('python3', ['-m', 'pip', 'check']);
check('python3', ['-c', ${JSON.stringify(`import importlib, importlib.metadata as md, json, sys
from packaging.requirements import Requirement
for line in json.loads(sys.argv[1]):
    r = Requirement(line.split(' --hash=')[0])
    if r.marker and not r.marker.evaluate():
        continue
    actual = md.version(r.name)
    if actual not in r.specifier:
        raise RuntimeError(f'{r.name}: expected {r.specifier}, got {actual}')
    distribution = md.distribution(r.name)
    modules = distribution.read_text('top_level.txt')
    if modules:
        for module in modules.splitlines():
            if module.strip():
                importlib.import_module(module.strip())
`)}, JSON.stringify(contract.python)]);
console.log(JSON.stringify({ status: 'passed', agents: contract.agents, node: contract.node, imports: contract.imports, python: contract.python }));
`
}

/** 每次调用都执行；包括已有归档、缓存镜像和直接 pack 入口，不存在跳过选项。 */
export function assertStandardRuntimeImage(programRoot: string, assetRoot: string | undefined, arch: Arch, image: { id?: string; tag?: string; archive?: string; role?: RuntimeRole }, source?: string) {
  if (!assetRoot) throw new Error('打包标准 Runtime 必须提供数据根以定位业务仓')
  const reference = image.tag || (image.id || image.archive ? '' : expectedImage(programRoot, arch, process.env, image.role).tag)
  let info = image.archive ? inspectImageArchive(image.archive, reference, arch) : inspectImage(image.id || reference)
  const role = readRuntimeRole(info.labels?.[runtimeRoleLabel])
  if (image.role && role !== image.role) throw new Error(`标准 Runtime 用途应为 ${image.role}，实际为 ${role}`)
  const contract = assertStandardRuntimeDependencies(programRoot, assetRoot, { source, arch, role })
  const expected = expectedImage(programRoot, arch, process.env, role)
  const problems = verifyImageInfo(info, { arch, fingerprint: expected.fingerprint, id: image.id })
  if (problems.length) throw new Error(`标准 Runtime 严格校验失败：${problems.join('；')}`)
  if (image.archive) {
    const archiveId = info.id
    let available = false
    try { available = inspectImage(info.id).id === info.id } catch { /* 在打包机导入归档进行真实离线验证。 */ }
    if (!available) info = loadImageArchive(image.archive, { id: info.id, arch, fingerprint: expected.fingerprint })
    const loadedProblems = verifyImageInfo(info, { arch, fingerprint: expected.fingerprint, id: archiveId })
    if (loadedProblems.length) throw new Error(loadedProblems.join('；'))
  }
  const directory = mkdtempSync(join(tmpdir(), 'hep-runtime-audit-'))
  try {
    const script = join(directory, 'audit.mjs')
    writeFileSync(script, runtimeDependencyProbe(contract))
    // 宿主临时目录保持私有，单文件挂载后由镜像内的非 root 用户读取。
    chmodSync(script, 0o644)
    console.error(`标准 Runtime 强制校验：${contract.agents.join('、')}；镜像 ${info.id}；禁用网络`)
    const receipt = JSON.parse(run('docker', ['run', '--pull', 'never', '--rm', '--network', 'none', '--read-only',
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m', '--env', 'npm_config_cache=/tmp/npm', '--env', 'PYTHONDONTWRITEBYTECODE=1',
      '--platform', `linux/${arch}`,
      '--entrypoint', 'node', '--mount', `type=bind,source=${script},target=/opt/dsh-standalone/audit.mjs,readonly`, info.id,
      '/opt/dsh-standalone/audit.mjs'], { timeout: 0 }).trim().split('\n').at(-1)!)
    if (receipt.status !== 'passed') throw new Error('镜像未返回依赖校验成功回执')
    console.error(`标准 Runtime 本次业务依赖校验通过：${contract.agents.join('、')}`)
    return { image: info.id, fingerprint: expected.fingerprint, ...receipt, role, scope: contract.scope, agentReports: contract.agentReports }
  } finally { rmSync(directory, { recursive: true, force: true }) }
}
