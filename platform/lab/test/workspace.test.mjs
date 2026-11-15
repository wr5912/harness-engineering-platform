import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'
import { doctorLab, initializeLab, planUpdate, readLab, repositoryNames, repositoryPaths, statusLab } from '../workspace.mts'
import { repositoryIdentity, transportCandidates } from '../../repository-remotes.mjs'

const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-lab-test-')), destination = join(root, 'lab'), repositories = {}
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const key of Object.keys(repositoryNames)) {
    const path = join(root, `${key}-source`)
    mkdirSync(path)
    git(path, 'init', '-b', 'main'); git(path, 'config', 'user.name', 'Lab Test'); git(path, 'config', 'user.email', 'lab@example.invalid')
    writeFileSync(join(path, 'README.md'), 'fixture\n')
    writeFileSync(join(path, '.gitignore'), '.env\nsessions/\nnode_modules/\n')
    if (key === 'platform_manager_dsh_home') { mkdirSync(join(path, 'profiles/web'), { recursive: true }); writeFileSync(join(path, 'profiles/web/package.json'), '{"dsh":{"profile":{"bundles":[]}}}\n') }
    if (key === 'business_agents') { mkdirSync(join(path, 'agents/demo'), { recursive: true }); writeFileSync(join(path, 'agents/demo/harness.yaml'), 'schema_version: 1\n'); writeFileSync(join(path, 'manifest.yaml'), 'schema_version: 1\nagents:\n  - agent_id: demo\n    path: agents/demo\n    status: archived\n') }
    git(path, 'add', '.'); git(path, 'commit', '-qm', 'fixture')
    repositories[key] = { url: path, ref: 'main', commit: git(path, 'rev-parse', 'HEAD') }
  }
  const data = repositories.data.url
  mkdirSync(join(data, 'registry/agents'), { recursive: true })
  writeFileSync(join(data, 'registry/agents/demo.yaml'), `agent_id: demo\nsource_repository: ${repositories.business_agents.url}\nsource_commit: ${repositories.business_agents.commit}\nagent_path: agents/demo\n`)
  git(data, 'add', '.'); git(data, 'commit', '-qm', 'registry')
  repositories.data.commit = git(data, 'rev-parse', 'HEAD')
  return { root, destination, repositories }
}
function mirrorFixture(t, options = {}) {
  const f = fixture(t), localSource = f.repositories.business_agents.url
  const github = 'git@github.com:wr5912/business-agents.git', gitlab = 'http://172.16.138.233/ai-soc/business-agents.git'
  const canonical = options.locked ? gitlab : github
  f.repositories.business_agents.url = github
  const data = f.repositories.data.url
  writeFileSync(join(data, 'registry/agents/demo.yaml'), `agent_id: demo\nsource_repository: ${canonical}\nsource_commit: ${f.repositories.business_agents.commit}\nagent_path: agents/demo\n`)
  if (options.locked) {
    mkdirSync(join(data, 'locks'))
    writeFileSync(join(data, 'locks/repositories.yaml'), `repositories:\n  business_agents:\n    url: ${canonical}\n    ref: main\n    commit: ${f.repositories.business_agents.commit}\n`)
  }
  git(data, 'add', '.'); git(data, 'commit', '-qm', 'mirror provenance')
  f.repositories.data.commit = git(data, 'rev-parse', 'HEAD')
  const preferred = transportCandidates(github)[0]
  const binary = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const directory = join(f.root, 'bin'), calls = join(f.root, 'git-calls.jsonl')
  mkdirSync(directory)
  const configuration = { ...options, urls: [github, gitlab], preferred, localSource, binary, calls, businessPath: join(f.destination, repositoryPaths.business_agents) }
  writeFileSync(join(directory, 'git'), `#!/usr/bin/env node
const {spawnSync}=require('node:child_process');
const {appendFileSync,mkdirSync,writeFileSync}=require('node:fs');
const {join}=require('node:path');
const config=${JSON.stringify(configuration)};
let args=process.argv.slice(2);
const command=args.find(value=>['clone','fetch','ls-remote','cat-file'].includes(value));
const url=args.find(value=>config.urls.includes(value));
if(command==='cat-file'&&config.forceFetch&&args.includes(config.businessPath))process.exit(1);
if(url&&['clone','fetch','ls-remote'].includes(command)){
 appendFileSync(config.calls,JSON.stringify({command,url})+'\\n');
 if(command==='ls-remote'&&config.emptyLookup)process.exit(0);
 if(config.failPreferred&&url===config.preferred){
  if(command==='clone'){const path=args.at(-1);mkdirSync(path,{recursive:true});writeFileSync(join(path,'partial-clone'),'fixture');}
  process.stderr.write('fixture transport unavailable');process.exit(1);
 }
 if(command==='fetch'&&config.fakeFetchSuccess)process.exit(0);
 args=args.map(value=>value===url?config.localSource:value);
}
const result=spawnSync(config.binary,args,{stdio:'inherit'});
if(command==='clone'&&url&&result.status===0){
 const remote=spawnSync(config.binary,['-C',args.at(-1),'remote','set-url','origin',url],{stdio:'inherit'});
 if(remote.status!==0)process.exit(remote.status??1);
 if(config.concurrentTargetFile){mkdirSync(config.businessPath,{recursive:true});writeFileSync(join(config.businessPath,'user.txt'),'用户并行文件');}
}
process.exit(result.status??1);
`, { mode: 0o755 })
  const previous = process.env.PATH
  process.env.PATH = directory + delimiter + previous
  t.after(() => { process.env.PATH = previous })
  return { ...f, canonical, preferred, alternate: transportCandidates(github)[1], calls: () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [] }
}
test('四仓固定SHA按业务目录检出、重复执行幂等，check-only完全不落盘', t => {
  const f = fixture(t)
  const plan = initializeLab({ ...f, checkOnly: true })
  assert.equal(plan.check_only, true); assert.equal(existsSync(f.destination), false)
  const first = initializeLab(f)
  assert.equal(first.validation.valid, true, JSON.stringify(first.validation))
  assert.equal(first.validation.agent_count, 1)
  assert.equal(first.manifest.initializer_version, 2)
  assert.equal(first.manifest.paths.dsh_home, join(f.destination, 'platform-manager-dsh-home'))
  assert.equal(first.manifest.paths.business_agents_root, join(f.destination, repositoryPaths.business_agents))
  assert.equal(first.manifest.paths.manager_workspace_root, join(f.destination, 'manager-workspace'))
  assert.equal(first.start.environment.HARNESS_MANAGER_WORKSPACE_ROOT, join(f.destination, 'manager-workspace'))
  const marker = join(f.destination, 'manager-workspace/.manager-workspace')
  assert.equal(lstatSync(marker).isFile(), true)
  assert.ok(readFileSync(marker, 'utf8').trim())
  for (const key of ['data', 'business_agents']) {
    const path = join(f.destination, repositoryPaths[key])
    assert.equal(lstatSync(path).isDirectory(), true)
    assert.equal(lstatSync(path).isSymbolicLink(), false)
    assert.equal(git(path, 'rev-parse', '--show-toplevel'), path)
    assert.equal(existsSync(join(f.destination, repositoryNames[key])), false)
  }
  assert.equal('runtime' in first.manifest, false)
  assert.equal(existsSync(join(f.destination, 'hep-lab.yaml')), true)
  assert.equal(existsSync(join(f.destination, '.hep-lab')), false)
  const before = readFileSync(join(f.destination, 'hep-lab.yaml'), 'utf8')
  initializeLab({ ...f, reuse: true })
  assert.equal(readFileSync(join(f.destination, 'hep-lab.yaml'), 'utf8'), before)
  assert.equal(doctorLab(f.destination).valid, true)
  assert.equal(statusLab(f.destination).repositories.business_agents.matches_lock, true)
  assert.equal(planUpdate(f.destination).repositories.every(item => !item.changed), true)
})
test('doctor拒绝缺失或链接形式的管理工作区项目边界标记', t => {
  const f = fixture(t); initializeLab(f)
  const marker = join(f.destination, 'manager-workspace/.manager-workspace')
  rmSync(marker)
  assert.ok(doctorLab(f.destination).issues.some(item => item.code === 'manager_workspace'))
  symlinkSync(join(f.destination, 'platform-manager-dsh-home/README.md'), marker)
  assert.ok(doctorLab(f.destination).issues.some(item => item.code === 'manager_workspace'))
})
test('历史并列清单仍可读取，新清单拒绝混合布局和仓库链接', t => {
  const f = fixture(t); initializeLab(f)
  const manifest = readLab(f.destination)
  for (const key of ['data', 'business_agents']) {
    const target = join(f.destination, repositoryNames[key])
    renameSync(manifest.repositories[key].path, target)
    manifest.repositories[key].path = target
  }
  manifest.paths.business_agents_root = manifest.repositories.business_agents.path
  delete manifest.paths.manager_workspace_root
  writeFileSync(join(f.destination, 'hep-lab.yaml'), JSON.stringify(manifest))
  assert.equal(readLab(f.destination).repositories.data.path, join(f.destination, repositoryNames.data))
  symlinkSync(manifest.repositories.data.path, join(f.destination, repositoryPaths.data), 'dir')
  manifest.repositories.data.path = join(f.destination, repositoryPaths.data)
  writeFileSync(join(f.destination, 'hep-lab.yaml'), JSON.stringify(manifest))
  assert.throws(() => readLab(f.destination), /路径布局无效/)
  symlinkSync(manifest.repositories.business_agents.path, join(f.destination, repositoryPaths.business_agents), 'dir')
  manifest.repositories.business_agents.path = join(f.destination, repositoryPaths.business_agents)
  manifest.paths.business_agents_root = manifest.repositories.business_agents.path
  manifest.paths.manager_workspace_root = join(f.destination, 'manager-workspace')
  writeFileSync(join(f.destination, 'hep-lab.yaml'), JSON.stringify(manifest))
  assert.throws(() => readLab(f.destination), /符号链接/)
})
test('doctor校验业务仓当前验收定义且拒绝数据仓中的旧评测引用', t => {
  const f = fixture(t), business = f.repositories.business_agents.url, data = f.repositories.data.url
  writeFileSync(join(business, 'manifest.yaml'), 'schema_version: 1\nagents:\n  - agent_id: demo\n    path: agents/demo\n    status: active\n    evaluation_path: agents/demo/evaluation.md\n')
  writeFileSync(join(business, 'agents/demo/evaluation.md'), '# 当前验收定义\n')
  git(business, 'add', '.'); git(business, 'commit', '-qm', 'active evaluation')
  f.repositories.business_agents.commit = git(business, 'rev-parse', 'HEAD')
  const registry = `agent_id: demo\nsource_repository: ${business}\nsource_commit: ${f.repositories.business_agents.commit}\nagent_path: agents/demo\nevaluation_source:\n  repository: ${business}\n  commit: ${f.repositories.business_agents.commit}\n  path: agents/demo/evaluation.md\n`
  writeFileSync(join(data, 'registry/agents/demo.yaml'), registry)
  git(data, 'add', '.'); git(data, 'commit', '-qm', 'active evaluation reference')
  f.repositories.data.commit = git(data, 'rev-parse', 'HEAD')
  const result = initializeLab(f)
  assert.equal(result.validation.valid, true, JSON.stringify(result.validation))
  writeFileSync(join(f.destination, repositoryPaths.data, 'registry/agents/demo.yaml'), registry.replace(`  repository: ${business}\n`, `  repository: ${data}\n`))
  assert.ok(doctorLab(f.destination).warnings.some(item => item.code === 'agent_reference'))
})
test('只提供数据仓库时从 locks/repositories.yaml 推导其余三库', t => {
  const f = fixture(t), data = f.repositories.data.url
  mkdirSync(join(data, 'locks'), { recursive: true })
  writeFileSync(join(data, 'locks/repositories.yaml'), `repositories:
  platform:
    url: ${f.repositories.platform.url}
    commit: ${f.repositories.platform.commit}
  platform_manager_dsh_home:
    url: ${f.repositories.platform_manager_dsh_home.url}
    commit: ${f.repositories.platform_manager_dsh_home.commit}
  business_agents:
    url: ${f.repositories.business_agents.url}
    commit: ${f.repositories.business_agents.commit}
`)
  git(data, 'add', '.'); git(data, 'commit', '-qm', 'repository locks')
  const repositories = { data: { url: data, commit: git(data, 'rev-parse', 'HEAD') } }
  const result = initializeLab({ ...f, repositories })
  assert.equal(result.validation.valid, true, JSON.stringify(result.validation))
  for (const key of ['platform', 'platform_manager_dsh_home', 'business_agents']) assert.equal(result.manifest.repositories[key].commit, f.repositories[key].commit)
  assert.equal(result.manifest.repositories.data.commit, repositories.data.commit)
})
test('check-only 不为推导锁定临时下载数据仓库', t => {
  const f = fixture(t), repositories = { data: f.repositories.data }
  assert.throws(() => initializeLab({ ...f, repositories, checkOnly: true }), /check-only.*不能 clone\/fetch/)
  assert.equal(existsSync(f.destination), false)
})
test('CLI 只传数据仓库参数即可初始化四库工作区', t => {
  const f = fixture(t), data = f.repositories.data.url
  mkdirSync(join(data, 'locks'), { recursive: true })
  writeFileSync(join(data, 'locks/repositories.yaml'), `repositories:
  platform:
    url: ${f.repositories.platform.url}
    commit: ${f.repositories.platform.commit}
  platform_manager_dsh_home:
    url: ${f.repositories.platform_manager_dsh_home.url}
    commit: ${f.repositories.platform_manager_dsh_home.commit}
  business_agents:
    url: ${f.repositories.business_agents.url}
    commit: ${f.repositories.business_agents.commit}
`)
  git(data, 'add', '.'); git(data, 'commit', '-qm', 'repository locks')
  const cli = new URL('../cli.mts', import.meta.url).pathname
  const result = spawnSync(process.execPath, [cli, 'init', '--destination', f.destination, '--data-repository', data, '--data-commit', git(data, 'rev-parse', 'HEAD'), '--json'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const output = JSON.parse(result.stdout)
  assert.equal(output.status, 'succeeded')
  assert.equal(output.manifest.repositories.business_agents.commit, f.repositories.business_agents.commit)
})
test('dirty工作树、非空目录、来源和版本冲突均保留用户内容', t => {
  const f = fixture(t); initializeLab(f)
  const path = join(f.destination, repositoryPaths.business_agents, 'README.md')
  writeFileSync(path, '用户修改\n')
  const reused = initializeLab({ ...f, reuse: true })
  assert.equal(reused.validation.valid, true, JSON.stringify(reused.validation))
  assert.equal(readFileSync(path, 'utf8'), '用户修改\n')
  const planned = planUpdate(f.destination)
  assert.equal(planned.plan_only, true)
  assert.equal(statusLab(f.destination).repositories.business_agents.dirty, true)
  assert.equal(doctorLab(f.destination).valid, true)
  const other = join(f.root, 'not-empty'); mkdirSync(other); writeFileSync(join(other, 'user.txt'), 'keep')
  assert.throws(() => initializeLab({ ...f, destination: other }), /非 hep-lab/)
  assert.equal(readFileSync(join(other, 'user.txt'), 'utf8'), 'keep')
  git(join(f.destination, repositoryPaths.business_agents), 'remote', 'set-url', 'origin', f.repositories.data.url)
  assert.throws(() => initializeLab({ ...f, reuse: true }), /未提交|来源/)
})
test('复用 gitlab 远端并接受 HTTP 来源，检查过程不修改已有仓库', t => {
  const f = fixture(t); initializeLab(f)
  const business = join(f.destination, repositoryPaths.business_agents)
  git(business, 'remote', 'rename', 'origin', 'gitlab')
  assert.equal(initializeLab({ ...f, reuse: true }).validation.valid, true)
  assert.equal(doctorLab(f.destination).valid, true)
  assert.equal(git(business, 'remote'), 'gitlab')
  const repositories = structuredClone(f.repositories)
  repositories.business_agents.url = 'http://gitlab.example.invalid/ai-soc/business-agents.git'
  git(business, 'remote', 'set-url', 'gitlab', repositories.business_agents.url)
  git(business, 'remote', 'add', 'origin', f.repositories.data.url)
  const result = initializeLab({ ...f, repositories, reuse: true, checkOnly: true })
  assert.equal(result.repositories.business_agents.url, repositories.business_agents.url)
  assert.equal(git(business, 'remote', 'get-url', 'gitlab'), repositories.business_agents.url)
  assert.equal(git(business, 'status', '--porcelain'), '')
  assert.equal(git(business, 'rev-parse', 'HEAD'), f.repositories.business_agents.commit)
  const manifest = readLab(f.destination)
  manifest.repositories.business_agents.url = repositories.business_agents.url
  writeFileSync(join(f.destination, 'hep-lab.yaml'), JSON.stringify(manifest))
  assert.equal(readLab(f.destination).repositories.business_agents.url, repositories.business_agents.url)
  git(business, 'remote', 'remove', 'gitlab')
  assert.throws(() => initializeLab({ ...f, repositories, reuse: true, checkOnly: true }), /来源不匹配/)
})
test('镜像传输失败按候选顺序回退，来源保持原值且更新计划只读', t => {
  const f = mirrorFixture(t, { failPreferred: true, forceFetch: true })
  delete f.repositories.business_agents.commit
  const result = initializeLab({ ...f, allowFloatingRef: true })
  assert.equal(result.validation.valid, true, JSON.stringify(result.validation))
  assert.equal(result.manifest.repositories.business_agents.url, f.canonical)
  const business = result.manifest.repositories.business_agents.path
  assert.equal(git(business, 'remote', 'get-url', 'origin'), f.alternate)
  const remotes = git(business, 'remote').split('\n').map(name => git(business, 'remote', 'get-url', name))
  assert.deepEqual(new Set(remotes.map(repositoryIdentity)), new Set(transportCandidates(f.canonical).map(repositoryIdentity)))
  assert.deepEqual(f.calls(), ['ls-remote', 'clone', 'fetch'].flatMap(command => [{ command, url: f.preferred }, { command, url: f.alternate }]))
  const before = readFileSync(join(f.destination, 'hep-lab.yaml'), 'utf8'), observed = f.calls().length
  assert.equal(planUpdate(f.destination).repositories.every(item => !item.changed), true)
  assert.deepEqual(f.calls().slice(observed), [{ command: 'ls-remote', url: f.preferred }, { command: 'ls-remote', url: f.alternate }])
  assert.equal(readFileSync(join(f.destination, 'hep-lab.yaml'), 'utf8'), before)
  assert.equal(existsSync(join(business, 'partial-clone')), false)
})
test('已有空目录中克隆失败仍可换源，自有临时文件完整清理', t => {
  const f = mirrorFixture(t, { failPreferred: true })
  const business = join(f.destination, repositoryPaths.business_agents)
  mkdirSync(business, { recursive: true })
  const result = initializeLab(f)
  assert.equal(result.validation.valid, true, JSON.stringify(result.validation))
  assert.equal(git(business, 'remote', 'get-url', 'origin'), f.alternate)
  assert.deepEqual(f.calls(), [{ command: 'clone', url: f.preferred }, { command: 'clone', url: f.alternate }])
  assert.equal(existsSync(join(business, 'partial-clone')), false)
  assert.deepEqual(readdirSync(dirname(business)).filter(name => name.startsWith('.hep-lab-clone-')), [])
})
test('克隆期间出现用户文件时拒绝发布，不清理目标或重新换源', t => {
  const f = mirrorFixture(t, { concurrentTargetFile: true })
  const business = join(f.destination, repositoryPaths.business_agents)
  mkdirSync(business, { recursive: true })
  assert.throws(() => initializeLab(f), /ENOTEMPTY|EEXIST/)
  assert.equal(readFileSync(join(business, 'user.txt'), 'utf8'), '用户并行文件')
  assert.equal(existsSync(join(business, '.git')), false)
  assert.deepEqual(f.calls(), [{ command: 'clone', url: f.preferred }])
  assert.deepEqual(readdirSync(dirname(business)).filter(name => name.startsWith('.hep-lab-clone-')), [])
})
test('已知镜像输入可匹配锁，清单及 Agent 来源各自保留地址，复用不改 origin', t => {
  const f = mirrorFixture(t, { locked: true })
  const data = f.repositories.data.url
  const registry = join(data, 'registry/agents/demo.yaml')
  writeFileSync(registry, readFileSync(registry, 'utf8').replace(f.canonical, f.repositories.business_agents.url))
  git(data, 'add', '.'); git(data, 'commit', '-qm', 'preserve mirrored provenance')
  f.repositories.data.commit = git(data, 'rev-parse', 'HEAD')
  const result = initializeLab(f)
  assert.equal(result.validation.valid, true, JSON.stringify(result.validation))
  assert.equal(result.manifest.repositories.business_agents.url, f.canonical)
  const business = result.manifest.repositories.business_agents.path
  const origin = git(business, 'remote', 'get-url', 'origin')
  assert.equal(origin, f.preferred)
  assert.ok(readFileSync(join(result.manifest.repositories.data.path, 'registry/agents/demo.yaml'), 'utf8').includes(`source_repository: ${f.repositories.business_agents.url}`))
  assert.equal(initializeLab({ ...f, reuse: true }).validation.valid, true)
  assert.equal(git(business, 'remote', 'get-url', 'origin'), origin)
})
test('远端成功但 ref 不存在时立即拒绝，不尝试另一镜像或创建目录', t => {
  const f = mirrorFixture(t, { emptyLookup: true })
  delete f.repositories.business_agents.commit
  assert.throws(() => initializeLab({ ...f, allowFloatingRef: true }), /ref 不存在/)
  assert.deepEqual(f.calls(), [{ command: 'ls-remote', url: f.preferred }])
  assert.equal(existsSync(f.destination), false)
})
test('clone 与 fetch 成功后的提交语义错误保留现场，不换源掩盖错误', t => {
  const f = mirrorFixture(t, { fakeFetchSuccess: true })
  f.repositories.business_agents.commit = 'a'.repeat(40)
  assert.throws(() => initializeLab(f), /Git checkout 失败/)
  assert.deepEqual(f.calls(), [{ command: 'clone', url: f.preferred }, { command: 'fetch', url: f.preferred }])
  assert.equal(existsSync(join(f.destination, repositoryPaths.business_agents, '.git')), true)
  assert.equal(existsSync(join(f.destination, 'hep-lab.yaml')), false)
})
test('浮动分支冻结实际 SHA，固定提交不受来源分支后续移动影响', t => {
  const f = fixture(t)
  const floating = Object.fromEntries(Object.entries(f.repositories).map(([key, { url, ref }]) => [key, { url, ref }]))
  assert.throws(() => initializeLab({ ...f, repositories: floating }), /缺少 commit/)
  const result = initializeLab({ ...f, repositories: floating, allowFloatingRef: true })
  assert.equal(result.manifest.repositories.business_agents.commit, f.repositories.business_agents.commit)
  const source = f.repositories.business_agents.url
  writeFileSync(join(source, 'README.md'), 'new branch head\n')
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'advance branch')
  const pinned = initializeLab({ ...f, destination: join(f.root, 'other') })
  assert.equal(pinned.manifest.repositories.business_agents.commit, f.repositories.business_agents.commit)
  assert.equal(initializeLab({ ...f, destination: join(f.root, 'other'), reuse: true }).validation.valid, true)
})
test('原生 Profile 只读取 Cordis 入口与 patch，不把包管理元数据作为配置', t => {
  const f = fixture(t), home = f.repositories.platform_manager_dsh_home.url
  writeFileSync(join(home, 'profiles/web/pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\n')
  writeFileSync(join(home, 'profiles/web/metadata.yaml'), 'description: profile metadata\n')
  writeFileSync(join(home, 'profiles/web/cordis.yml'), '[]\n')
  writeFileSync(join(home, 'profiles/web/cordis.patch.yml'), '[]\n')
  git(home, 'add', '.'); git(home, 'commit', '-qm', 'native profile')
  f.repositories.platform_manager_dsh_home.commit = git(home, 'rev-parse', 'HEAD')
  assert.equal(initializeLab(f).validation.valid, true)
  assert.equal(doctorLab(f.destination).valid, true)
})
test('lock不一致只提醒，继续初始化并保留用户文件', t => {
  const f = fixture(t), data = f.repositories.data.url
  const business = f.repositories.business_agents.url
  writeFileSync(join(business, 'lock-advance.txt'), 'advance\n')
  git(business, 'add', '.'); git(business, 'commit', '-qm', 'lock advance')
  const remoteCommit = git(business, 'rev-parse', 'HEAD')
  mkdirSync(join(data, 'locks'), { recursive: true })
  writeFileSync(join(data, 'locks/repositories.yaml'), `repositories:\n  business_agents:\n    url: ${f.repositories.business_agents.url}\n    commit: ${remoteCommit}\n`)
  git(data, 'add', '.'); git(data, 'commit', '-qm', 'bad lock'); f.repositories.data.commit = git(data, 'rev-parse', 'HEAD')
  const warnings = [], originalError = console.error
  console.error = (...args) => warnings.push(args.join(' '))
  let result
  try { result = initializeLab(f) } finally { console.error = originalError }
  assert.equal(result.validation.valid, true, JSON.stringify(result.validation))
  assert.ok(warnings.some(item => /锁定/.test(item)), warnings.join('\n'))
  assert.equal(existsSync(join(f.destination, repositoryPaths.business_agents)), true)
  assert.equal(existsSync(join(f.destination, 'hep-lab.yaml')), true)
})
test('拒绝已移除的元数据目录', t => {
  const f = fixture(t)
  mkdirSync(join(f.destination, '.hep-lab'), { recursive: true })
  assert.throws(() => initializeLab(f), /已移除的 \.hep-lab 元数据目录/)
})
test('控制仓上下文与运行清单共存，旧入口不删除工作区文件', t => {
  const f = fixture(t)
  mkdirSync(join(f.destination, '.hep-lab'), { recursive: true })
  writeFileSync(join(f.destination, '.hep-lab/sources.json'), '{"schema_version":1}\n')
  writeFileSync(join(f.destination, 'AGENTS.md'), 'workspace context\n')
  git(f.root, 'init', '-b', 'main')
  const result = initializeLab(f)
  assert.equal(result.validation.valid, true)
  assert.equal(readLab(f.destination).repositories.platform.commit, f.repositories.platform.commit)
  assert.equal(readFileSync(join(f.destination, 'AGENTS.md'), 'utf8'), 'workspace context\n')
  assert.equal(doctorLab(f.destination).valid, true)
})
test('doctor拒绝tracked凭据、嵌套repo和Registry错绑', t => {
  const f = fixture(t); initializeLab(f)
  const business = join(f.destination, repositoryPaths.business_agents)
  git(business, 'config', 'user.name', 'Lab Test'); git(business, 'config', 'user.email', 'lab@example.invalid')
  writeFileSync(join(business, '.env'), 'KEY=fixture\n'); git(business, 'add', '-f', '.env'); git(business, 'commit', '-qm', 'unsafe')
  mkdirSync(join(business, 'nested')); git(join(business, 'nested'), 'init', '-b', 'main')
  const report = doctorLab(f.destination)
  assert.equal(report.valid, false)
  // 仓库状态冲突只产生 warning；精确治理检查仍报告真正的凭据和嵌套仓风险。
  const manifest = readLab(f.destination); manifest.repositories.business_agents.commit = git(business, 'rev-parse', 'HEAD')
  rmSync(join(business, 'nested'), { recursive: true })
  const config = JSON.stringify(manifest)
  writeFileSync(join(f.destination, 'hep-lab.yaml'), config)
  const unsafe = doctorLab(f.destination)
  assert.ok(unsafe.issues.some(item => item.code === 'runtime_or_secret_path'))
  assert.ok(unsafe.warnings.some(item => item.code === 'agent_reference'))
  mkdirSync(join(business, 'nested')); git(join(business, 'nested'), 'init', '-b', 'main')
  writeFileSync(join(business, '.gitignore'), '.env\nsessions/\nnode_modules/\nnested/\n')
  git(business, 'add', '.gitignore'); git(business, 'commit', '-qm', 'ignore nested'); manifest.repositories.business_agents.commit = git(business, 'rev-parse', 'HEAD')
  writeFileSync(join(f.destination, 'hep-lab.yaml'), JSON.stringify(manifest))
  assert.ok(doctorLab(f.destination).issues.some(item => item.code === 'nested_repository'))
})
test('输入拒绝含凭据URL、选项伪装、短SHA和符号链接目的地', t => {
  const f = fixture(t)
  for (const url of ['https://user:password@example.invalid/repo', '-upload-pack=bad', 'https://example.invalid/repo?token=secret']) {
    const repositories = structuredClone(f.repositories); repositories.data.url = url
    assert.throws(() => initializeLab({ ...f, repositories, checkOnly: true }), /地址/)
  }
  const repositories = structuredClone(f.repositories); repositories.data.commit = 'abc'
  assert.throws(() => initializeLab({ ...f, repositories }), /40 位/)
  const link = join(f.root, 'link'); symlinkSync(f.root, link)
  assert.throws(() => initializeLab({ ...f, destination: join(link, 'lab') }), /符号链接/)
})
test('CLI不接受update执行和未知参数，不回显Git凭据诊断', t => {
  const cli = new URL('../cli.mts', import.meta.url).pathname
  for (const args of [['update', '--lab', '/missing'], ['status', '--lab', '/missing', '--force'], ['init', '--destination', '/missing'], ['init', '--destination', '/missing', '--isolate-runtime']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 2)
    assert.ok(result.stderr.startsWith('hep-lab:'))
  }
})
test('CLI版本、JSON错误和请求ID符合稳定入口合同', t => {
  const cli = new URL('../cli.mts', import.meta.url).pathname
  const version = spawnSync(process.execPath, [cli, '--version', '--json'], { encoding: 'utf8' })
  assert.equal(version.status, 0)
  const versionValue = JSON.parse(version.stdout)
  assert.equal(versionValue.schema_version, 1)
  assert.equal(versionValue.name, 'hep-lab')
  assert.match(versionValue.version, /^\d+\.\d+\.\d+$/)
  assert.match(versionValue.revision, /^[0-9a-f]{40}$/)
  const failed = spawnSync(process.execPath, [cli, 'status', '--lab', '/missing', '--json', '--request-id', 'req-contract'], { encoding: 'utf8' })
  assert.equal(failed.status, 2)
  assert.equal(failed.stderr, '')
  const failure = JSON.parse(failed.stdout)
  assert.equal(failure.schema_version, 1)
  assert.equal(failure.request_id, 'req-contract')
  assert.equal(failure.error.code, 'invalid_input')
  const parseFailure = spawnSync(process.execPath, [cli, 'status', '--json', '--unknown'], { encoding: 'utf8' })
  assert.equal(parseFailure.status, 2)
  assert.equal(parseFailure.stderr, '')
  assert.equal(JSON.parse(parseFailure.stdout).error.code, 'invalid_input')
})
test('doctor只解析原生Profile，报告不存在引用与机器依赖并容许tokens.txt', t => {
  const f = fixture(t), home = f.repositories.platform_manager_dsh_home.url
  writeFileSync(join(home, 'profiles/web/cordis.patch.yml'), '- id: fixture\n  config:\n    value: !!js process.exit(99)\n')
  writeFileSync(join(home, 'tokens.txt'), '词元文件\n')
  git(home, 'add', '.'); git(home, 'commit', '-qm', 'native expression'); f.repositories.platform_manager_dsh_home.commit = git(home, 'rev-parse', 'HEAD')
  assert.equal(initializeLab(f).validation.valid, true)
  const localHome = join(f.destination, 'platform-manager-dsh-home')
  writeFileSync(join(localHome, 'profiles/web/cordis.patch.yml'), '- id: fixture\n  name: /path-that-does-not-exist/plugin.mjs\n')
  const issue = doctorLab(f.destination)
  assert.ok(issue.issues.some(item => item.code === 'profile_configuration'))
  writeFileSync(join(localHome, 'profiles/web/package.json'), '{"dsh":{"profile":{"bundles":[]}},"dependencies":{"fixture":"file:/machine/plugin.tgz"}}')
  assert.ok(doctorLab(f.destination).issues.some(item => item.code === 'profile_configuration' && item.message.includes('绝对路径')))
})
test('doctor复用 PATH 中 DSH 的原生 bundle 解析，只报告真正缺失的依赖', t => {
  const f = fixture(t), home = f.repositories.platform_manager_dsh_home.url
  const bin = join(f.root, 'bin'), installation = join(f.root, 'cli'), entry = join(installation, 'bin.js')
  const native = join(installation, 'node_modules/@deepseek-ai/dsh-app-boot')
  mkdirSync(bin); mkdirSync(native, { recursive: true }); writeFileSync(entry, '')
  symlinkSync(entry, join(bin, 'dsh'))
  writeFileSync(join(native, 'package.json'), JSON.stringify({ main: 'index.cjs' }))
  writeFileSync(join(native, 'index.cjs'), `exports.resolveBundleDir = (bin, name, anchor, profile) => {
    require('node:assert/strict').equal(bin, 'dsh');
    require('node:assert/strict').equal(anchor, ${JSON.stringify(entry)});
    require('node:assert/strict').ok(profile.endsWith('/profiles/web'));
    if (name === '@fixture/in-box') return '/native/bundle';
    throw new Error('missing bundle');
  }`)
  writeFileSync(join(home, 'profiles/web/package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@fixture/in-box', '@fixture/missing'] } } }))
  git(home, 'add', '.'); git(home, 'commit', '-qm', 'installation bundles'); f.repositories.platform_manager_dsh_home.commit = git(home, 'rev-parse', 'HEAD')
  const previousEntry = process.env.HARNESS_DSH_ENTRY, previousPath = process.env.PATH
  t.after(() => {
    if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY; else process.env.HARNESS_DSH_ENTRY = previousEntry
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath
  })
  delete process.env.HARNESS_DSH_ENTRY; process.env.PATH = bin + delimiter + (previousPath ?? '')
  const report = initializeLab(f).validation
  assert.equal(report.valid, true, JSON.stringify(report))
  const pending = report.warnings.filter(item => item.code === 'profile_dependency_pending')
  assert.equal(pending.length, 1)
  assert.match(pending[0].message, /@fixture\/missing/)
  // 没有 CLI 时，以包清单识别本地 bundle，不要求它导出 JavaScript 入口。
  process.env.HARNESS_DSH_ENTRY = join(f.root, 'missing-cli')
  const localBundle = join(f.destination, 'platform-manager-dsh-home/profiles/web/node_modules/@fixture/in-box')
  mkdirSync(localBundle, { recursive: true }); writeFileSync(join(localBundle, 'package.json'), '{"exports":{}}')
  assert.deepEqual(doctorLab(f.destination).warnings.filter(item => item.code === 'profile_dependency_pending'), pending)
})
test('损坏YAML只输出格式错误，不泄漏正文内容', t => {
  const f = fixture(t); initializeLab(f)
  writeFileSync(join(f.destination, 'hep-lab.yaml'), 'secret: [DO_NOT_PRINT_THE_PAYLOAD')
  assert.throws(() => readLab(f.destination), error => error.message.includes('YAML') && !error.message.includes('DO_NOT_PRINT'))
})
