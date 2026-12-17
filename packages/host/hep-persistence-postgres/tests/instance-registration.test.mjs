import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  checkInstanceRegistrationAvailable, listInstanceRegistrations, postgresInstanceRegistry, readInstanceRegistration,
  savePostgresInstanceRegistration,
} from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-instance-registration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const program = join(root, 'program'), data = join(root, 'data')
  const directory = join(data, '.hep/state/instances')
  mkdirSync(join(directory, 'sample'), { recursive: true })
  writeFileSync(join(directory, 'sample/instance.json'), '{"source":"file"}\n')
  const env = { ...process.env, HARNESS_INSTANCE_STATE_ROOT: '', XDG_STATE_HOME: '' }
  return { root, program, data, directory, env }
}

function writeProgramFile(program, name, content) {
  const path = join(program, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function currentRegistryFixture(t) {
  const f = fixture(t)
  t.mock.property(process, 'env', f.env)
  const readPackage = 'packages/host/hep-persistence-postgres'
  const writePackage = 'packages/host/hep-instances'
  const credential = join(f.program, 'fixture-database-url')
  const readerManifest = readPackage + '/package.json', writerManifest = writePackage + '/package.json'
  const readerSource = './contracts/instance-database.ts', writerSource = './contracts/postgres-registry.ts'
  const define = (manifest, name, target) => writeProgramFile(f.program, manifest, JSON.stringify({ type: 'module', exports: { [name]: target } }))
  define(readerManifest, './instance-database', readerSource)
  define(writerManifest, './postgres-registry', writerSource)
  writeProgramFile(f.program, '.hep/state/config/hep-platform.env', `HEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${credential}\n`)
  writeProgramFile(f.program, 'packages/tooling/hep-deploy/platform-support/store/instances.mts', "throw new Error('current installation selected the legacy registry')")
  return { ...f, readPackage, writePackage, readerManifest, writerManifest, readerSource, writerSource, credential, define }
}

test('冻结程序从公开源读取文件登记，同一函数可由冷宿主直接加载', t => {
  const f = fixture(t)
  const programFiles = [
    'packages/host/hep-persistence-postgres/package.json',
    'packages/host/hep-persistence-postgres/contracts/instance-registration.ts',
    'packages/host/hep-context/contracts/paths.ts',
    'packages/host/hep-context/contracts/strict-json.ts',
    'packages/host/hep-context/contracts/program-io.ts',
    'packages/host/hep-context/contracts/environment.ts', 'packages/host/hep-context/contracts/environment-schema.ts', 'packages/host/hep-context/contracts/config-lock.ts',
    'packages/host/hep-context/contracts/migration-file.ts',
  ]
  for (const path of programFiles) {
    const destination = join(f.program, path)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(new URL('../../../../' + path, import.meta.url), destination)
  }
  mkdirSync(join(f.directory, 'invalid'))
  writeFileSync(join(f.directory, 'invalid/instance.json'), '[]\n')
  delete f.env.HARNESS_PROGRAM_ROOT
  const command = `
    import assert from 'node:assert/strict'
    import { existsSync } from 'node:fs'
    import * as contract from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
    const [program, data] = process.argv.slice(1)
    assert.equal(existsSync('node_modules'), false)
    assert.equal(existsSync('lib'), false)
    assert.equal(existsSync('../../../packages/tooling/hep-deploy/platform-support/store/registration.mts'), false)
    assert.equal(contract.postgresInstanceRegistry(program), false)
    assert.deepEqual(await contract.readInstanceRegistration(program, data, 'sample'), { source: 'file' })
    assert.equal(await contract.readInstanceRegistration(program, data, 'missing'), null)
    await assert.rejects(contract.readInstanceRegistration(program, data, 'bad name'), /实例名无效/)
    await assert.rejects(contract.listInstanceRegistrations(program, data), /实例登记不是对象/)
    const errors = []
    const entries = await contract.listInstanceRegistrationEntries(program, data, { unreadableFile: path => errors.push(path) })
    assert.deepEqual(entries, [{ name: 'sample', payload: { source: 'file' } }])
    assert.equal(errors.length, 1)
    assert.ok(errors[0].endsWith('/invalid/instance.json'))
  `
  execFileSync(process.execPath, ['--input-type=module', '--eval', command, f.program, f.data], {
    cwd: join(f.program, 'packages/host/hep-persistence-postgres'), env: f.env, timeout: 5000,
  })
})

test('PG 登记按指定程序选择后端，保留数据根与注入 reader 的失败语义', async t => {
  const f = fixture(t)
  t.mock.property(process, 'env', f.env)
  const pgProgram = join(f.root, 'configured-program')
  const config = join(pgProgram, '.hep/state/config/hep-platform.env')
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, 'HEP_INSTANCE_PG_ENABLED=true\n')
  assert.equal(postgresInstanceRegistry(f.program), false)
  assert.equal(postgresInstanceRegistry(pgProgram), true)
  assert.deepEqual(await listInstanceRegistrations(f.program, f.data), [{ name: 'sample', source: 'file' }])
  await assert.rejects(savePostgresInstanceRegistration(f.program, f.data, { name: 'sample' }), /仍使用文件实例登记/)
  await assert.rejects(readInstanceRegistration(pgProgram, f.data, 'sample'), /缺少 PostgreSQL 实例登记连接文件/)
  const failure = new Error('合成数据连接不可用')
  const reader = { async list() { return [{ name: 'sample', source: 'injected' }] }, async check() { throw failure } }
  assert.deepEqual(await listInstanceRegistrations(pgProgram, f.data, reader), [{ name: 'sample', source: 'injected' }])
  await assert.rejects(checkInstanceRegistrationAvailable(pgProgram, f.data, reader), {
    code: 'postgres_unavailable', cause: failure,
  })
  await checkInstanceRegistrationAvailable(f.program, f.data, reader)

  const credential = join(pgProgram, 'fixture-database-url')
  writeFileSync(config, `HEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${credential}\n`)
  mkdirSync(join(pgProgram, 'packages/tooling/hep-deploy/platform-support/store'), { recursive: true })
  writeFileSync(join(pgProgram, 'packages/tooling/hep-deploy/platform-support/store/instances.mts'), `
    import assert from 'node:assert/strict'
    export async function listInstances(dataRoot: string, file: string, name?: string) {
      assert.equal(dataRoot, ${JSON.stringify(f.data)})
      assert.equal(file, ${JSON.stringify(credential)})
      assert.equal(name, 'sample')
      return [{ payload: { name, source: 'selected-program' } }]
    }
    export async function saveInstance(dataRoot: string, file: string, record: object) {
      assert.equal(dataRoot, ${JSON.stringify(f.data)})
      assert.equal(file, ${JSON.stringify(credential)})
      return record
    }
  `)
  assert.deepEqual(await readInstanceRegistration(pgProgram, f.data, 'sample'), { name: 'sample', source: 'selected-program' })
  assert.deepEqual(await savePostgresInstanceRegistration(pgProgram, f.data, { name: 'sample' }), { name: 'sample' })
})

test('当前安装的读取和保存分别由选定根声明的 H14、H07 出口处理', async t => {
  const f = currentRegistryFixture(t)
  const scope = `import assert from 'node:assert/strict'
    function verify(data, file) {
      assert.equal(data, ${JSON.stringify(f.data)})
      assert.equal(file, ${JSON.stringify(f.credential)})
    }`
  writeProgramFile(f.program, join(f.readPackage, f.readerSource), scope + `
    export async function listInstances(data, file, name) {
      verify(data, file)
      return name === 'missing' ? [] : [{ payload: { name: name ?? 'sample', source: 'H14' } }]
    }
    export async function checkInstanceDatabase(data, file) { verify(data, file) }`)
  writeProgramFile(f.program, join(f.writePackage, f.writerSource), scope + `
    export function createPostgresRegistry(program) {
      assert.equal(program, ${JSON.stringify(f.program)})
      return { async saveInstance(data, file, record) {
        verify(data, file)
        return { id: 'H07-' + record.name }
      } }
    }`)

  assert.deepEqual(await readInstanceRegistration(f.program, f.data, 'sample'), { name: 'sample', source: 'H14' })
  assert.equal(await readInstanceRegistration(f.program, f.data, 'missing'), null)
  assert.deepEqual(await listInstanceRegistrations(f.program, f.data), [{ name: 'sample', source: 'H14' }])
  await checkInstanceRegistrationAvailable(f.program, f.data)
  assert.deepEqual(await savePostgresInstanceRegistration(f.program, f.data, { name: 'sample' }), { id: 'H07-sample' })

  writeProgramFile(f.program, f.writerManifest, '{invalid')
  await checkInstanceRegistrationAvailable(f.program, f.data)
  f.define(f.writerManifest, './postgres-registry', f.writerSource)
  writeProgramFile(f.program, f.readerManifest, '{invalid')
  assert.deepEqual(await savePostgresInstanceRegistration(f.program, f.data, { name: 'sample' }), { id: 'H07-sample' })
})

test('已声明的实例登记当前入口缺件或声明错误时不回读旧模块', async t => {
  const f = currentRegistryFixture(t)
  await assert.rejects(readInstanceRegistration(f.program, f.data, 'sample'), /instance-database\.ts/)
  await assert.rejects(savePostgresInstanceRegistration(f.program, f.data, { name: 'sample' }), /postgres-registry\.ts/)
  await assert.rejects(checkInstanceRegistrationAvailable(f.program, f.data), error =>
    error.code === 'postgres_unavailable' && /instance-database\.ts/.test(error.cause?.message ?? ''))
  const reader = { async list() { return [{ name: 'injected' }] }, async check() {} }
  assert.deepEqual(await listInstanceRegistrations(f.program, f.data, reader), [{ name: 'injected' }])
  await checkInstanceRegistrationAvailable(f.program, f.data, reader)

  f.define(f.readerManifest, './instance-database', './contracts/other.ts')
  f.define(f.writerManifest, './postgres-registry', null)
  await assert.rejects(readInstanceRegistration(f.program, f.data, 'sample'), /实例登记公开入口声明无效.*instance-database/)
  await assert.rejects(savePostgresInstanceRegistration(f.program, f.data, { name: 'sample' }), /实例登记公开入口声明无效.*postgres-registry/)
  writeProgramFile(f.program, f.readerManifest, 'null')
  await assert.rejects(readInstanceRegistration(f.program, f.data, 'sample'), /实例登记包清单无效.*hep-persistence-postgres/)
})

test('现行程序遗漏实例后端登记时拒绝执行旧模块', async t => {
  const f = currentRegistryFixture(t)
  writeProgramFile(f.program, join(f.readPackage, f.readerSource), '')
  writeProgramFile(f.program, f.readerManifest, '{"exports":{}}')
  await assert.rejects(readInstanceRegistration(f.program, f.data, 'sample'), /实例登记公开入口未声明.*instance-database/)

  rmSync(join(f.program, f.writePackage), { recursive: true })
  writeProgramFile(f.program, 'packages/host/hep-context/contracts/program-io.ts', '')
  await assert.rejects(savePostgresInstanceRegistration(f.program, f.data, { name: 'sample' }), /实例登记公开入口未声明.*postgres-registry/)

  writeProgramFile(f.program, f.readerManifest, '{"exports":[]}')
  await assert.rejects(readInstanceRegistration(f.program, f.data, 'sample'), /实例登记包清单无效.*hep-persistence-postgres/)
  writeProgramFile(f.program, f.readerManifest, '{"exports":{"./instance-database":"./contracts/other.ts","./instance-database":"./contracts/instance-database.ts"}}')
  await assert.rejects(readInstanceRegistration(f.program, f.data, 'sample'), error =>
    /实例登记包清单无效/.test(error.message) && /duplicate key/.test(error.cause?.message ?? ''))
})

test('选定程序只执行根内的实例登记合同', async t => {
  const f = currentRegistryFixture(t)
  const foreign = join(f.root, 'foreign.mts')
  writeFileSync(foreign, "export async function listInstances() { return [{ payload: { source: 'other-program' } }] }")
  const source = join(f.program, f.readPackage, f.readerSource)
  mkdirSync(dirname(source))
  symlinkSync(foreign, source)
  await assert.rejects(readInstanceRegistration(f.program, f.data, 'sample'), /实例登记入口越界.*instance-database/)
})
