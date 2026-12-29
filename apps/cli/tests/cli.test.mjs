import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { platformEnvPath } from '../../../packages/host/hep-context/contracts/environment.ts'
import { addUnregisteredCatalogFixture, installCatalogFixture } from '../../../tests/support/mcp-catalog.mts'
import { tmpdir } from 'node:os'
import { installPathsCliFixture } from './fixtures/paths.mts'

const platform = new URL('../../../packages/tooling/hep-deploy/platform-support/', import.meta.url).pathname
const project = new URL('../../../', import.meta.url).pathname
const hep = join(platform, 'hep')
const app = join(project, 'apps/cli/hep')
const deploy = join(platform, 'dsh-deploy')

function run(command, args, cwd = project, env = {}) {
  return spawnSync(command, args, { cwd, encoding: 'utf8', env: { ...process.env, HEP_ROOT: project, ...env } })
}

test('hep help and version provide a stable JSON surface', () => {
  const help = run(hep, ['--help', '--json'])
  assert.equal(help.status, 0, help.stderr)
  const value = JSON.parse(help.stdout)
  assert.equal(value.schema_version, 1)
  assert.equal(value.name, 'hep')
  assert.ok(value.domains.some(item => item.id === 'agent'))
  assert.equal(value.contract.json, '--json')
  const version = run(hep, ['--version', '--json'])
  assert.equal(version.status, 0, version.stderr)
  const actual = JSON.parse(version.stdout)
  const source = run('git', ['rev-parse', 'HEAD'])
  assert.equal(source.status, 0, source.stderr)
  assert.equal(actual.commit, source.stdout.trim())
  assert.equal(actual.version, '0.0.0-dev.g' + actual.commit.slice(0, 12))
})

test('产品 CLI 和旧命令在任意调用目录共享参数、回执与退出码', () => {
  for (const [args, status] of [
    [['--help', '--json'], 0],
    [['--version', '--json'], 0],
    [['unknown', '--json'], 2],
    [['paths', '--json'], 0],
  ]) {
    const before = run(hep, args, tmpdir()), current = run(app, args, tmpdir())
    assert.equal(before.status, status, before.stderr)
    assert.equal(current.status, status, current.error?.message ?? current.stderr)
    assert.equal(current.stdout, before.stdout)
  }
})

test('审计与实例域迁移保留公开 CLI 的预览回执、帮助和严格错误', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-domain-cli-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'fixture data'), audit = join(data, '.hep/state/business-control/state.json')
  const workspace = 'workspace-cutover-cli'
  const events = { events: [{ id: 'fixture', at: '2026-12-01T08:00:00Z', action: 'document-open', outcome: 'succeeded' }] }
  const source = JSON.stringify(events) + '\n'
  mkdirSync(dirname(audit), { recursive: true })
  writeFileSync(audit, source)
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  const configRoot = join(root, 'fixture program config')
  const config = platformEnvPath(configRoot)
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, `HEP_DATABASE_URL_FILE=${join(root, 'never-opened.url')}\n`)
  const env = { HEP_DATA_ROOT: data, HARNESS_ASSET_ROOT: data, HEP_OFFLINE: '1',
    HEP_DATABASE_URL_FILE: undefined, HEP_PYTHON: join(root, 'missing-python'), HARNESS_PYTHON: join(root, 'missing-python') }
  const call = (entry, ...args) => run(entry, ['data', ...args], root, env)
  const digest = value => createHash('sha256').update(value).digest('hex')
  for (const [domain, expected] of [
    ['audit', { source_digest: digest(source), issues: [], count: 1 }],
    ['instances', { source_digest: digest(workspace + '\0'), instances: [], issues: [] }],
  ]) {
    const options = ['migrate-domain', domain, '--dry-run', '--data-root', basename(data), '--json']
    const product = call(app, ...options), compatibility = call(hep, ...options)
    assert.equal(product.status, 0, product.stderr)
    assert.equal(compatibility.status, 0, compatibility.stderr)
    assert.equal(product.stdout, compatibility.stdout)
    assert.deepEqual(JSON.parse(product.stdout), { status: 'planned', workspace_id: workspace, ...expected })
  }
  const auditHelp = call(app, 'migrate-domain', 'audit', '-h')
  assert.equal(auditHelp.status, 0, auditHelp.stderr)
  assert.match(auditHelp.stdout, /hep data reconcile audit/)
  const instanceHelp = call(hep, 'reconcile', '--help')
  assert.equal(instanceHelp.status, 0, instanceHelp.stderr)
  assert.match(instanceHelp.stdout, /hep data reconcile instances/)
  for (const [domain, args, message] of [
    ['audit', ['--activate'], /Unknown option '--activate'/],
    ['instances', ['-h'], /Unknown option '-h'/],
    ['instances', ['--apply', '--dry-run'], /只能选择一项/],
    ['audit', ['--apply', '--url-file', 'unused'], /预览回执中的 --source-digest/],
    ['audit', ['--apply', '--root', basename(configRoot)], /预览回执中的 --source-digest/],
    ['instances', ['--activate', '--url-file', 'unused', '--source-digest', 'a'.repeat(64)], /需要由 hep db backup 生成的 --backup-file/],
  ]) {
    const refused = call(app, 'migrate-domain', domain, ...args)
    assert.equal(refused.status, 1, refused.stderr)
    assert.equal(refused.stdout, '')
    assert.match(refused.stderr, message)
  }
  assert.equal(readFileSync(audit, 'utf8'), source)
  assert.deepEqual([existsSync(join(data, '.hep/state/postgres')), existsSync(join(data, '.hep/state/platform-service'))], [false, false])
})

test('评测域迁移和 Decision 保留公开 CLI 的预览、帮助与参数约束', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-evaluation-domain-cli-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'fixture data'), workspace = 'workspace-evaluation-cli'
  const source = JSON.stringify({ schemaVersion: 1, id: workspace }) + '\n'
  mkdirSync(data)
  writeFileSync(join(data, 'workspace.json'), source)
  const env = { HEP_DATA_ROOT: data, HARNESS_ASSET_ROOT: data, HEP_OFFLINE: '1' }
  const options = ['data', 'migrate-domain', 'evaluation', '--dry-run', '--data-root', basename(data), '--json']
  const expected = { status: 'planned', workspace_id: workspace, source_digest: createHash('sha256').update(workspace + '\n').digest('hex'),
    issues: [], runs: [], decisions: [] }
  for (const entry of [app, hep]) {
    const result = run(entry, options, root, env)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), expected)
  }
  for (const args of [
    ['data', 'reconcile', 'evaluation', '--help'],
    ['eval', 'record-decision', 'never-read.json', '--help'],
    ['eval', 'export-decision', 'never-read', '--help'],
  ]) {
    const result = run(hep, args, root, env)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /hep data reconcile evaluation[\s\S]*hep eval record-decision[\s\S]*hep eval export-decision/)
  }
  const refused = run(app, [...options, '--backup-file', 'unused'], root, env)
  assert.equal(refused.status, 1, refused.stderr)
  assert.equal(refused.stdout, '')
  assert.match(refused.stderr, /--backup-file 仅用于导入或激活评测域/)
  assert.equal(readFileSync(join(data, 'workspace.json'), 'utf8'), source)
  assert.equal(existsSync(join(data, '.hep/state')), false)
})

test('业务控制迁移用隔离程序根保留文件预览、对账帮助与备份约束', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-business-domain-cli-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'fixture data'), workspace = 'workspace-business-control-cli'
  const state = join(data, '.hep/state/business-control/state.json')
  const source = JSON.stringify({ schemaVersion: 1, restrictionVersion: 2, sessions: {}, restrictions: {} }) + '\n'
  const config = platformEnvPath(join(root, 'fixture program'))
  mkdirSync(dirname(state), { recursive: true })
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(state, source)
  writeFileSync(config, 'HEP_INSTANCE_PG_ENABLED=false\n')
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  const env = { HEP_DATA_ROOT: data, HARNESS_ASSET_ROOT: data, HEP_OFFLINE: '1' }
  const args = ['data', 'migrate-domain', 'business-control', '--dry-run', '--root', 'fixture program', '--data-root', basename(data), '--json']
  const expected = { status: 'planned', workspace_id: workspace,
    source_digest: createHash('sha256').update(source).digest('hex'), restriction_version: 2, sessions: 0, restrictions: 0,
    archived_sessions: 0, archived_restrictions: 0, external_sessions: 0, external_invocations: 0, external_registrations: 0,
    external_management_receipts: 0, external_audit_records: 0, issues: [], instance_authority: 'filesystem', instance_issues: [] }
  for (const entry of [app, hep]) {
    const result = run(entry, args, root, env)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), expected)
  }
  const help = run(hep, ['data', 'reconcile', 'business-control', '--help'], root, env)
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /hep data reconcile business-control/)
  const refused = run(app, [...args, '--backup-file', 'unused'], root, env)
  assert.equal(refused.status, 1, refused.stderr)
  assert.equal(refused.stdout, '')
  assert.match(refused.stderr, /--backup-file 和 --instance-binding-digest 仅用于业务控制域的正式导入或激活/)
  assert.equal(readFileSync(state, 'utf8'), source)
})

test('数据库恢复从选定程序根读取业务权威合同，缺件时停在归档处理前', t => {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-postgres-restore-root-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const toolPath = 'packages/tooling/hep-deploy'
  const tool = join(root, toolPath), owner = join(root, 'packages/host/hep-persistence-postgres')
  const data = join(root, 'data'), contracts = join(owner, 'contracts')
  const config = platformEnvPath(root)
  for (const path of [tool, contracts, data, dirname(config)]) mkdirSync(path, { recursive: true })
  symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'), 'dir')
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-zz-test-restore-root' }))
  writeFileSync(config, 'HEP_BUSINESS_CONTROL_PG_ENABLED=true\n')
  writeFileSync(join(tool, 'package.json'), JSON.stringify({ exports: { './postgres-projections': './postgres-projections.mts' } }))
  writeFileSync(join(owner, 'package.json'), JSON.stringify({ exports: { './business-authority-store': './contracts/business-authority-store.ts' } }))
  copyFileSync(join(project, toolPath, 'postgres-projections.mts'), join(tool, 'postgres-projections.mts'))
  writeFileSync(join(tool, 'postgres-archive.mts'), 'export function restoreDatabase() { throw new Error("unexpected database restore") }\n')
  writeFileSync(join(tool, 'mcp-registry-maintenance.mts'), 'export function refreshMcpProjections() { throw new Error("unexpected MCP projection") }\n')
  const restore = () => run(hep, ['db', 'restore', '--root', root, '--data-root', data,
    '--url-file', join(root, 'never-opened.url'), '--file', join(root, 'never-opened.dump')], project,
    { HEP_BUSINESS_CONTROL_PG_ENABLED: undefined })
  const result = restore()
  assert.equal(result.status, 1, result.error?.message ?? result.stderr)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /业务控制 PostgreSQL 公开入口缺失：packages\/host\/hep-persistence-postgres\/contracts\/business-authority-store\.ts/)
  assert.doesNotMatch(result.stderr, /unexpected database restore|unexpected MCP projection/)

  const old = join(root, 'packages/tooling/hep-deploy/platform-support/store')
  mkdirSync(old, { recursive: true })
  writeFileSync(join(old, 'restore-authorities.mts'), 'throw new Error("unexpected historical fallback")\n')
  rmSync(join(tool, 'postgres-projections.mts'))
  writeFileSync(join(tool, 'package.json'), JSON.stringify({ exports: { './postgres-installation-provider': './postgres-installation-provider.mts' } }))
  const incomplete = restore()
  assert.equal(incomplete.status, 1, incomplete.error?.message ?? incomplete.stderr)
  assert.match(incomplete.stderr, /目标程序的 PostgreSQL 投影入口声明无效/)
  assert.doesNotMatch(incomplete.stderr, /unexpected historical fallback/)
})

test('部署启动器和产品命令在调用目录之外提供同一维护帮助', () => {
  const direct = run(deploy, ['--help'], tmpdir())
  assert.equal(direct.status, 0, direct.stderr)
  assert.match(direct.stdout, /dsh-deploy/)
  for (const args of [['deploy'], ['backup'], ['restore'], ['uninstall']]) {
    const result = run(hep, [...args, '--help'], tmpdir())
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, direct.stdout)
  }
  const retired = run(hep, ['mcp', 'migrate'], tmpdir())
  assert.equal(retired.status, 1, retired.stderr)
  assert.match(retired.stderr + retired.stdout, /未知 MCP 命令：migrate/)
})

test('产品源码检查无需初始化 Python 解释器', () => {
  const unavailable = join(project, '.hep/state', 'missing-python-cli-test')
  for (const entry of [app, hep]) {
    const result = run(entry, ['check', '--help'], tmpdir(), { HEP_PYTHON: unavailable, HARNESS_PYTHON: unavailable })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /hep check/)
  }
})

test('Node 管理和部署命令在没有 Python 的工具环境中进入真实 CLI', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-cli-no-python-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'bin'), program = join(root, 'program')
  mkdirSync(bin)
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  installPathsCliFixture(program)
  for (const name of ['bash', 'dirname', 'flock', 'git', 'uname']) symlinkSync(`/usr/bin/${name}`, join(bin, name))
  const env = { PATH: bin, HEP_NODE: process.execPath, HARNESS_PROGRAM_ROOT: program, HARNESS_ASSET_ROOT: root,
    HEP_PYTHON: undefined, HARNESS_PYTHON: undefined, HEP_LFX_PYTHON: undefined, HEP_PNPM: undefined,
    HEP_DSH: undefined, HARNESS_DSH_ENTRY: undefined, HEP_OFFLINE: '1' }
  const readonly = [
    [app, ['agent', '--help'], 0, /^用法：hep agent <action> --asset-root/m],
    [app, ['data', 'task-files', '--help'], 0, /^用法：hep data task-files open\|inspect\|close/m],
    [hep, ['image', '--help'], 0, /hep image/],
    [hep, ['restore', '--dry-run'], 1, /restore 需要 --from/],
    [deploy, ['update', '--management-only', '--help'], 0, /dsh-deploy/],
    [deploy, ['restore', '--dry-run'], 1, /restore 需要 --from/],
  ]
  for (const [entry, args, status, output] of readonly) {
    const result = run(entry, args, root, env)
    assert.equal(result.status, status, result.error?.message ?? result.stderr)
    assert.match(result.stdout + result.stderr, output)
  }
  const unavailable = join(root, 'missing-python')
  const configured = run(hep, ['restore', '--dry-run'], root,
    { ...env, HEP_PYTHON: unavailable, HARNESS_PYTHON: unavailable })
  assert.equal(configured.status, 1)
  assert.match(configured.stderr, /restore 需要 --from/)
  const instance = run(hep, ['instance', 'up', '--dry-run'], root, env)
  assert.equal(instance.status, 2)
  assert.match(instance.stderr, /--source.*--mode/u)
})

test('公开实例分派在 Python 不可用时保留帮助和用法退出码', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-instance-help-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const unavailable = join(root, 'missing-python')
  const env = { HEP_PYTHON: unavailable, HARNESS_PYTHON: unavailable, HARNESS_ASSET_ROOT: root, HEP_OFFLINE: '1' }
  const cases = [
    [[], 2, 'stderr', /缺少实例命令/u],
    [['--help'], 0, 'stdout', /用法：hep instance.*\n[\s\S]*runtime-image-readiness/u],
    [['--repo', root, '-h'], 0, 'stdout', /用法：hep instance/u],
    [['--repo', '--help'], 2, 'stderr', /--repo.*数据根/u],
    [['fictional-operation'], 2, 'stderr', /未知实例命令：fictional-operation/u],
    [['plan', '--help'], 2, 'stderr', /未知实例命令：plan/u],
    [['--repo=' + root, 'up', '--help'], 0, 'stdout', /hep instance.*up.*--source business:<agent-id>[\s\S]*--dry-run[\s\S]*--replace[\s\S]*--lan-access/u],
    [['up', '--source', '--mode'], 2, 'stderr', /business:<agent-id>[\s\S]*可用 --mode：eval/u],
    [['--repo', root, 'reload', '--help'], 0, 'stdout', /hep instance.*reload.*--expected-asset-digest/u],
    [['reload-replacement'], 74, 'stderr', /私有历史命令.*hep instance reload/u],
    [['reload-replacement', '--help'], 74, 'stderr', /私有历史命令.*hep instance reload/u],
  ]
  for (const entry of [app, hep]) {
    for (const [args, status, stream, pattern] of cases) {
      const result = run(entry, ['instance', ...args], root, env)
      assert.equal(result.status, status, result.error?.message ?? result.stderr)
      assert.match(result[stream], pattern)
      assert.doesNotMatch(result.stdout + result.stderr, /HEP_PYTHON|可执行的 Python/u)
      if (args.includes('--help') && status === 0) {
        assert.doesNotMatch(result.stdout, /reload-replacement|snapshot:|authoring|verification|^\s+plan\s/mu)
      }
    }
    const json = run(entry, ['instance', 'fictional-operation', '--json'], root, env)
    assert.equal(json.status, 2, json.stderr)
    assert.equal(JSON.parse(json.stdout).error.code, 'unknown_command')
  }
})

test('clean archive launches both CLI paths before dependency installation', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-clean-archive-'))
  try {
    const archive = join(root, 'platform.tar')
    const files = run('git', ['ls-files', '-co', '--exclude-standard', '-z'])
    assert.equal(files.status, 0, files.stderr)
    const current = files.stdout.split('\0').filter(path => {
      if (!path) return false
      try { lstatSync(join(project, path)); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error }
    }).join('\0') + '\0'
    const packed = spawnSync('tar', ['--null', '-T', '-', '-cf', archive], { cwd: project, input: current, encoding: 'utf8' })
    assert.equal(packed.status, 0, packed.stderr)
    const checkout = join(root, 'installed program')
    mkdirSync(checkout)
    const unpack = run('tar', ['-xf', archive, '-C', checkout])
    assert.equal(unpack.status, 0, unpack.stderr)
    assert.ok(existsSync(join(checkout, 'packages/tooling/hep-deploy/platform-support/dsh-deploy')))
    assert.ok(existsSync(join(checkout, 'packages/tooling/hep-deploy/cli.mts')))
    assert.equal(existsSync(join(checkout, 'platform/deploy/cli.mts')), false)
    const entries = ['apps/cli/hep', 'packages/tooling/hep-deploy/platform-support/hep'].map(path => spawnSync(join(checkout, path), ['--help', '--json'], { cwd: root, encoding: 'utf8' }))
    for (const entry of entries) {
      assert.equal(entry.status, 0, entry.error?.message ?? entry.stderr)
      assert.equal(JSON.parse(entry.stdout).name, 'hep')
    }
    assert.equal(entries[0].stdout, entries[1].stdout)
    const result = spawnSync(join(checkout, 'packages/tooling/hep-deploy/platform-support/dsh-deploy'), ['--help'], { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /dsh-deploy/)
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|js-yaml/)
    const rejected = spawnSync(join(checkout, 'packages/tooling/hep-deploy/platform-support/hep'), ['restore', '--fictional-option'], { cwd: root, encoding: 'utf8' })
    assert.equal(rejected.status, 1, rejected.error?.message ?? rejected.stderr)
    assert.match(rejected.stderr, /不支持的选项：--fictional-option/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('unknown hep command has a machine-readable error', () => {
  const result = run(hep, ['unknown', '--json'])
  assert.equal(result.status, 2)
  const value = JSON.parse(result.stdout)
  assert.equal(value.status, 'failed')
  assert.equal(value.error.code, 'unknown_command')
})

function catalogCommand(program) {
  return (args, cwd = project) => spawnSync(process.execPath, [join(project, 'apps/cli/hep.mts'), ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, HEP_ROOT: program },
  })
}

test('数据 doctor 报告未登记的 MCP 组合并传播请求标识', t => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'hep-cli-doctor-'))
  t.after(() => rmSync(dataRoot, { recursive: true, force: true }))
  mkdirSync(join(dataRoot, 'mcp'))
  writeFileSync(join(dataRoot, 'mcp/manager.json'), '{"schemaVersion":2}')
  const call = catalogCommand(dataRoot)
  const args = ['data', 'doctor', '--data-root', dataRoot, '--request-id', 'doctor-check', '--json']
  installCatalogFixture(dataRoot)
  const pass = call(args)
  assert.equal(pass.status, 0, pass.stderr)
  const relative = call(['data', 'doctor', '--data-root', basename(dataRoot), '--request-id', 'doctor-check', '--json'], dirname(dataRoot))
  assert.equal(relative.status, 0, relative.stderr || relative.stdout)
  assert.deepEqual(JSON.parse(relative.stdout), JSON.parse(pass.stdout))
  const { domains, orphans } = JSON.parse(pass.stdout).value
  assert.deepEqual(orphans, [])
  assert.deepEqual(domains, {
    instances: { authority: 'filesystem', status: 'pending' },
    business_control: { authority: 'filesystem', status: 'pending' },
    evaluation: { authority: 'filesystem', status: 'pending' },
    mcp: { authority: 'filesystem', status: 'pending' },
    audit: { authority: 'unverified', status: 'unconfigured' },
  })
  addUnregisteredCatalogFixture(dataRoot, 'fixture-unregistered')
  const fail = call(args)
  assert.equal(fail.status, 1, fail.stderr)
  const report = JSON.parse(fail.stdout)
  assert.equal(report.request_id, 'doctor-check')
  assert.deepEqual(report.error.orphans, ['fixture-unregistered'])
})

test('hep mcp exposes read-only catalog and composition receipts', t => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'hep-cli-mcp-'))
  t.after(() => rmSync(dataRoot, { recursive: true, force: true }))
  mkdirSync(join(dataRoot, 'mcp'))
  writeFileSync(join(dataRoot, 'mcp/manager.json'), JSON.stringify({ servers: [{ id: 'fixture-service' }], groups: [{ id: 'fixture-group' }] }))
  installCatalogFixture(dataRoot, ['fixture-composition'])
  const call = catalogCommand(dataRoot)
  const catalog = call(['mcp', 'catalog', '--data-root', dataRoot, '--json'])
  assert.equal(catalog.status, 0, catalog.stderr)
  const catalogValue = JSON.parse(catalog.stdout)
  assert.equal(catalogValue.status, 'succeeded')
  assert.equal(catalogValue.value.registered_count, 1)
  assert.deepEqual(catalogValue.value.manager.server_ids, ['fixture-service'])
  const relative = call(['mcp', 'catalog', '--data-root', basename(dataRoot), '--json'], dirname(dataRoot))
  assert.equal(relative.status, 0, relative.stderr || relative.stdout)
  assert.deepEqual(JSON.parse(relative.stdout), catalogValue)
  const shown = call(['mcp', 'show', '--data-root', dataRoot, '--id', 'fixture-composition', '--json'])
  assert.equal(shown.status, 0, shown.stderr)
  const shownValue = JSON.parse(shown.stdout)
  assert.equal(shownValue.value.composition.id, 'fixture-composition')
})
