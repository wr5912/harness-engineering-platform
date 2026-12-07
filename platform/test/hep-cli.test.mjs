import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { addUnregisteredCatalogFixture, installCatalogFixture } from '../testkit/mcp-catalog.mts'
import { tmpdir } from 'node:os'

const platform = new URL('../', import.meta.url).pathname
const project = new URL('../../', import.meta.url).pathname
const hep = join(platform, 'hep')
const deploy = join(platform, 'dsh-deploy')

function run(command, args, cwd = project) {
  return spawnSync(command, args, { cwd, encoding: 'utf8', env: { ...process.env, HEP_ROOT: project } })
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
  assert.match(JSON.parse(version.stdout).version, /\d+\.\d+/)
})

test('hep delegates deployment help without loading plugin dependencies', () => {
  const result = run(hep, ['deploy', '--help'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /dsh-deploy/)
})

test('clean archive can show dsh-deploy help before dependency installation', () => {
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
    const checkout = join(root, 'platform')
    mkdirSync(checkout)
    const unpack = run('tar', ['-xf', archive, '-C', checkout])
    assert.equal(unpack.status, 0, unpack.stderr)
    assert.ok(existsSync(join(checkout, 'platform/dsh-deploy')))
    const result = run(join(checkout, 'platform/dsh-deploy'), ['--help'], checkout)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /dsh-deploy/)
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|js-yaml/)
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
  return (args, cwd = project) => spawnSync(process.execPath, [join(platform, 'hep.mts'), ...args], {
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

