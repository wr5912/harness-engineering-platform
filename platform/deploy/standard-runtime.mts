import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertStandardRuntimeDependencies, platformMcpServerPackages } from './agent/dependencies.mts'
import { expectedImage, inspectImage, inspectImageArchive, loadImageArchive, verifyImageInfo } from './image.mts'
import { run } from './fsutil.mts'
import type { Arch } from './manifest.mts'

export type RuntimeDependencyContract = ReturnType<typeof assertStandardRuntimeDependencies>

/** 在镜像自己的 Node/Python 中执行，禁止用宿主依赖或联网安装掩盖缺失。 */
export function runtimeDependencyProbe(contract: RuntimeDependencyContract) {
  return `import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const contract = ${JSON.stringify(contract)};
const dependencyRoot = '/opt/dsh-standalone/dependencies';
for (const [name, expected] of Object.entries(contract.node)) {
  const actual = JSON.parse(readFileSync(dependencyRoot + '/node_modules/' + name + '/package.json', 'utf8')).version;
  if (actual !== expected) throw new Error(name + ': expected ' + expected + ', got ' + actual);
}
for (const specifier of contract.imports) await import(specifier);
const check = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(command + ': ' + (result.error?.message || result.stderr || result.stdout));
  return result.stdout;
};
const installed = check('npm', ['ls', '--omit=dev', '--all', '--parseable', '--prefix', dependencyRoot]).trim().split('\\n');
for (const name of ${JSON.stringify(platformMcpServerPackages)}) {
  if (installed.some(path => path.endsWith('/node_modules/' + name))) throw new Error('共享标准 Runtime 不允许包含 MCP 服务端依赖：' + name);
}
const nativeStore = readdirSync('/opt/dsh/node_modules/.pnpm');
for (const name of [...${JSON.stringify(platformMcpServerPackages)}, '@modelcontextprotocol/server-everything', '@modelcontextprotocol/server-filesystem']) {
  if (nativeStore.some(entry => entry.startsWith(name.replace('/', '+') + '@'))) {
    throw new Error('共享标准 Runtime 的原生 DSH 不允许包含 MCP 服务端测试依赖：' + name);
  }
}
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
export function assertStandardRuntimeImage(programRoot: string, assetRoot: string | undefined, arch: Arch, image: { id?: string; tag?: string; archive?: string }) {
  if (!assetRoot) throw new Error('打包标准 Runtime 必须提供数据根以定位完整业务仓，不能跳过全部智能体依赖校验')
  const contract = assertStandardRuntimeDependencies(programRoot, assetRoot)
  const expected = expectedImage(programRoot, arch)
  let info = image.archive ? inspectImageArchive(image.archive, expected.tag, arch) : inspectImage(image.id || image.tag || expected.tag)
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
  console.error(`标准 Runtime 强制校验：${contract.agents.length} 个业务 Harness；镜像 ${info.id}；禁用网络`)
  // 工作目录保证 ESM 从标准 Runtime 解析依赖，标准输入支持本地和远程 Docker。
  const output = run('docker', ['run', '--pull', 'never', '--rm', '--interactive', '--network', 'none', '--platform', `linux/${arch}`,
    '--workdir', '/opt/dsh-standalone', '--entrypoint', 'node', info.id, '--input-type=module', '-'],
    { input: runtimeDependencyProbe(contract), timeout: 0 })
  const receipt = JSON.parse(output.trim().split('\n').at(-1)!)
  if (receipt.status !== 'passed') throw new Error('镜像未返回依赖校验成功回执')
  console.error(`标准 Runtime 全部业务依赖校验通过（${contract.agents.length} 个 Harness）`)
  return { image: info.id, fingerprint: expected.fingerprint, ...receipt }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [program, data, arch, target] = process.argv.slice(2)
  if (!program || !data) throw new Error('需要 program-root 和 data-root')
  if (target) {
    if (arch !== 'amd64' && arch !== 'arm64') throw new Error('需要 amd64 或 arm64')
    console.log(JSON.stringify(assertStandardRuntimeImage(resolve(program), resolve(data), arch, target.startsWith('sha256:') ? { id: target } : { tag: target })))
  } else console.log(JSON.stringify(assertStandardRuntimeDependencies(resolve(program), resolve(data))))
}
