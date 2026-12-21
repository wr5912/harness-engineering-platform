import assert from 'node:assert/strict'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { sha256File, sha256Text } from '../manifest.mts'
import { fstabForBind, planRelocation, relocate, relocationSource } from '../relocate.mts'

function fixture(t, managedConfiguration = false) {
  const base = mkdtempSync(join(tmpdir(), managedConfiguration ? 'hep-relocate-' : 'hep relocate '))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const prefix = join(base, 'program'), fromDataRoot = join(base, managedConfiguration ? 'old-data' : 'old data'), dataRoot = join(base, managedConfiguration ? 'new-data' : 'new data')
  for (const dir of [join(prefix, '.hep/state/config'), join(prefix, 'bin'), join(prefix, 'platform'),
    join(prefix, 'packages/tooling/hep-deploy/platform-support'), join(base, 'platform-manager-dsh-home'), fromDataRoot]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(prefix, '.hep/state/installation.json'), '{}')
  writeFileSync(join(prefix, 'bin/hep-env.sh'), `export HARNESS_ASSET_ROOT=\${HARNESS_ASSET_ROOT:-'${fromDataRoot}'}\n`)
  writeFileSync(join(prefix, 'platform/lifecycle.mts'), 'export const managedState = () => undefined; export const ownsPort = () => false')
  writeFileSync(join(fromDataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-kept', legacyRoots: ['/historical/data'] }))
  return { prefix, fromDataRoot, dataRoot }
}

function stageEnvironment(prefix) {
  const context = 'packages/host/hep-context'
  mkdirSync(join(prefix, context), { recursive: true })
  copyFileSync(new URL(`../../../../${context}/package.json`, import.meta.url), join(prefix, context, 'package.json'))
  for (const directory of ['contracts', 'resources']) {
    cpSync(new URL(`../../../../${context}/${directory}`, import.meta.url), join(prefix, context, directory), { recursive: true })
  }
  const dependencies = join(prefix, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')
  mkdirSync(dependencies, { recursive: true })
  symlinkSync(realpathSync(new URL('../platform-support/plugin/node_modules/zod', import.meta.url)), join(dependencies, 'zod'), 'dir')
}

function relocationStdin() {
  return relocationSource() + '\nconsole.log(JSON.stringify(await relocate(JSON.parse(process.argv[2]))))\n'
}

test('迁移同步安装级数据根和随数据移动的 HOME，失败后恢复原绑定', async t => {
  const { spawnSync } = await import('node:child_process')
  const options = fixture(t, true)
  const { prefix, fromDataRoot, dataRoot } = options
  stageEnvironment(prefix)
  mkdirSync(join(prefix, 'config'))
  const configuration = join(prefix, '.hep/state/config/hep-platform.env')
  const before = `# 现场配置\nHEP_DATA_ROOT=${fromDataRoot}\nHEP_PLATFORM_PORT=23491\n`
  writeFileSync(configuration, before, { mode: 0o600 })
  const oldHome = join(fromDataRoot, '.hep/state/platform-home')
  const newHome = join(dataRoot, '.hep/state/platform-home')
  mkdirSync(oldHome, { recursive: true })
  const environment = join(prefix, 'bin/hep-env.sh')
  const previousShell = readFileSync(environment, 'utf8') + `export HARNESS_MANAGER_DSH_HOME='${oldHome}'\n`
  writeFileSync(environment, previousShell)
  const home = join(prefix, 'test-user'), locator = join(home, 'conf/harness-engineering-platform/workspace.json')
  mkdirSync(join(locator, '..'), { recursive: true })
  const previousLocator = JSON.stringify({ assetRoot: fromDataRoot, managerDshHome: oldHome })
  writeFileSync(locator, previousLocator)
  const installedLifecycle = join(prefix, 'platform/lifecycle.mts')
  writeFileSync(installedLifecycle, readFileSync(installedLifecycle, 'utf8') + `\nexport { autostartRelocation } from ${JSON.stringify(new URL('../platform-lifecycle.mts', import.meta.url).href)}\n`)
  const unit = join(home, '.config/systemd/user/hep-platform-workspace-kept.service')
  const previousUnit = ['# Managed by harness-engineering-platform dsh-platform autostart.',
    `Environment="HARNESS_PROGRAM_ROOT=${prefix}"`, `Environment="HARNESS_ASSET_ROOT=${fromDataRoot}"`,
    `Environment="HARNESS_MANAGER_DSH_HOME=${oldHome}"`, ''].join('\n')
  mkdirSync(join(unit, '..'), { recursive: true })
  writeFileSync(unit, previousUnit, { mode: 0o600 })
  const tools = join(home, 'bin')
  mkdirSync(tools)
  const systemdCalls = join(home, 'systemd-calls')
  writeFileSync(join(tools, 'systemctl'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${systemdCalls}'\n`, { mode: 0o755 })
  const launcher = join(prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
  const run = () => spawnSync(process.execPath, ['--input-type=module', '-e',
    `import {relocate} from ${JSON.stringify(new URL('../relocate.mts', import.meta.url).href)}; console.log(JSON.stringify(await relocate(${JSON.stringify(options)})))`],
  { encoding: 'utf8', env: { ...process.env, HOME: home, PATH: tools + ':' + process.env.PATH, XDG_CONFIG_HOME: join(home, 'conf'),
    HARNESS_ASSET_ROOT: fromDataRoot, HARNESS_MANAGER_DSH_HOME: oldHome } })
  writeFileSync(launcher, '#!/bin/sh\nexit 17\n', { mode: 0o755 })
  const failed = run()
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /已恢复原定位/)
  assert.equal(readFileSync(configuration, 'utf8'), before)
  assert.equal(readFileSync(environment, 'utf8'), previousShell)
  assert.equal(readFileSync(locator, 'utf8'), previousLocator)
  assert.equal(readFileSync(unit, 'utf8'), previousUnit)
  assert.equal(existsSync(dataRoot), false)
  writeFileSync(launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const migrated = run()
  assert.equal(migrated.status, 0, migrated.stderr)
  assert.equal(JSON.parse(migrated.stdout).status, 'relocated')
  assert.equal(readFileSync(configuration, 'utf8'), before.replace(fromDataRoot, dataRoot))
  assert.match(readFileSync(environment, 'utf8'), new RegExp(`HARNESS_MANAGER_DSH_HOME='${newHome}'`))
  assert.deepEqual(JSON.parse(readFileSync(locator, 'utf8')), { assetRoot: dataRoot, managerDshHome: newHome })
  assert.equal(readFileSync(unit, 'utf8'), previousUnit.replaceAll(fromDataRoot, dataRoot))
  assert.deepEqual(readFileSync(systemdCalls, 'utf8').trim().split('\n'), Array(3).fill('--user daemon-reload'))
  assert.equal(realpathSync(oldHome), newHome)
})

test('数据迁移按目标清单读取其环境实现，缺失已声明的新入口时提前失败', async t => {
  const options = fixture(t, true)
  const { prefix, fromDataRoot, dataRoot } = options
  mkdirSync(join(prefix, 'config'))
  const file = join(prefix, '.hep/state/config/hep-platform.env')
  const original = `HEP_DATA_ROOT=${fromDataRoot}\n`
  writeFileSync(file, original)
  mkdirSync(join(prefix, 'platform/env'))
  writeFileSync(join(prefix, 'platform/env/config.mts'), `
    export function loadEnvironment({ root, overrides }) {
      if (root !== ${JSON.stringify(prefix)}) throw new Error('读取了不同程序根')
      if (overrides?.[0] !== undefined && overrides[0] !== ${JSON.stringify('HEP_DATA_ROOT=' + dataRoot)}) throw new Error('迁移覆盖值无效')
      return { HEP_DATA_ROOT: { value: ${JSON.stringify(fromDataRoot)} } }
    }
    export function setEnvironment() { throw new Error('预演不应写配置') }
  `)
  assert.equal((await relocate({ ...options, dryRun: true })).status, 'planned')
  stageEnvironment(prefix)
  rmSync(join(prefix, 'packages/host/hep-context/contracts/environment.ts'))
  await assert.rejects(relocate({ ...options, dryRun: true }), { code: 'ERR_MODULE_NOT_FOUND' })
  assert.equal(existsSync(dataRoot), false)
  assert.equal(readFileSync(file, 'utf8'), original)

  const incomplete = fixture(t, true)
  mkdirSync(join(incomplete.prefix, 'config'))
  writeFileSync(join(incomplete.prefix, '.hep/state/config/hep-platform.env'), 'HEP_PLATFORM_PORT=23491\n')
  mkdirSync(join(incomplete.prefix, 'platform/env'))
  writeFileSync(join(incomplete.prefix, 'platform/env/config.mts'), 'export function loadEnvironment() {}\n')
  await assert.rejects(relocate({ ...incomplete, dryRun: true }), /环境配置入口缺少读写合同/u)
  assert.equal(existsSync(incomplete.dataRoot), false)
})

test('移动 PostgreSQL 权威工作区和连接文件，prepare 失败时恢复原登记',
  { skip: !process.env.HEP_TEST_POSTGRES_IMAGE }, async t => {
    const { spawnSync } = await import('node:child_process')
    const { randomUUID } = await import('node:crypto')
    const { fileURLToPath } = await import('node:url')
    const { setEnvironment } = await import('../../../host/hep-context/contracts/environment.ts')
    const { corePostgresPaths, initializeCorePostgres, purgeCorePostgres } = await import('@harness-engineering-platform/hep-deploy/postgres-core')
    const { listWorkspaceAudit } = await import('@harness-engineering-platform/hep-persistence-postgres/audit')
    const { createPostgresRegistry } = await import('@harness-engineering-platform/hep-instances/postgres-registry')
    const { importInstances } = await import('@harness-engineering-platform/hep-persistence-postgres/instance-cutover')
    const { listInstances } = await import('@harness-engineering-platform/hep-persistence-postgres/instance-database')
    const { planInstanceImport } = await import('@harness-engineering-platform/hep-persistence-postgres/instance-import-source')
    const { databaseUrlFile, inspectStore } = await import('@harness-engineering-platform/hep-persistence-postgres/postgres-store')
    const { activateInstanceDatabase } = createPostgresRegistry(fileURLToPath(new URL('../../../../', import.meta.url)))
    const options = fixture(t, true)
    const { prefix, fromDataRoot, dataRoot } = options
    const id = 'workspace-' + randomUUID()
    writeFileSync(join(fromDataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id, legacyRoots: [] }))
    stageEnvironment(prefix)
    const legacyStore = join(prefix, 'packages/tooling/hep-deploy/platform-support/store')
    const legacyWorkspaceRelocation = join(legacyStore, 'workspace-relocation.mts')
    const legacyProjections = join(legacyStore, 'restore-authorities.mts')
    const persistence = join(prefix, 'packages/host/hep-persistence-postgres')
    const workspaceContract = './contracts/workspace-relocation.ts'
    const modernWorkspaceRelocation = join(persistence, workspaceContract)
    const deploy = join(prefix, 'packages/tooling/hep-deploy')
    const modernProjections = join(deploy, 'postgres-projections.mts')
    const workspaceSource = import.meta.resolve('@harness-engineering-platform/hep-persistence-postgres/workspace-relocation')
    const workspaceForwarder = `export { relocatePostgresWorkspace } from ${JSON.stringify(workspaceSource)}\n`
    const projectionSource = new URL('../postgres-projections.mts', import.meta.url)
    const projectionForwarder = `
      import * as postgresProjections from ${JSON.stringify(projectionSource.href)}
      export const restoreAuthoritativePostgres = postgresProjections.restoreAuthoritativePostgres
      export function refreshPostgresProjections(program, data, connection) {
        if (program !== ${JSON.stringify(prefix)}) throw new Error('投影刷新使用了不同程序根')
        return postgresProjections.refreshPostgresProjections(program, data, connection)
      }
    `
    mkdirSync(legacyStore, { recursive: true })
    writeFileSync(legacyWorkspaceRelocation, workspaceForwarder)
    writeFileSync(legacyProjections, projectionForwarder)
    const image = process.env.HEP_TEST_POSTGRES_IMAGE
    const local = corePostgresPaths(fromDataRoot, id)
    const launcher = join(prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
    const childOptions = { encoding: 'utf8', env: { ...process.env, HOME: prefix, XDG_CONFIG_HOME: join(prefix, 'test-config') } }
    const run = () => spawnSync(process.execPath, ['--input-type=module', '-e',
      `import {relocate} from ${JSON.stringify(new URL('../relocate.mts', import.meta.url).href)}; console.log(JSON.stringify(await relocate(${JSON.stringify(options)})))`],
    childOptions)
    try {
      await initializeCorePostgres(prefix, fromDataRoot, image)
      const registration = join(fromDataRoot, '.hep/state/instances/check')
      mkdirSync(registration, { recursive: true })
      writeFileSync(join(registration, 'instance.json'), JSON.stringify({ name: 'check', agent_id: 'check-agent', asset_root: fromDataRoot,
        workspace_id: id, profile: 'sdk', status: 'stopped' }))
      const plan = planInstanceImport(fromDataRoot)
      await importInstances(fromDataRoot, local.appUrlFile, plan.source_digest)
      await activateInstanceDatabase(fromDataRoot, local.appUrlFile, plan.source_digest)

      const auditProbe = join(prefix, 'account-audit-probe.mjs')
      const auditMarker = join(prefix, 'account-audit-written')
      const auditSource = import.meta.resolve('@harness-engineering-platform/hep-persistence-postgres/audit')
      const storeSource = import.meta.resolve('@harness-engineering-platform/hep-persistence-postgres/postgres-store')
      setEnvironment({ root: prefix, entries: [`HEP_DATA_ROOT=${fromDataRoot}`] })
      writeFileSync(auditProbe, `
        import { writeFileSync } from 'node:fs'
        import { recordWorkspaceAudit } from ${JSON.stringify(auditSource)}
        import { databaseUrlFile } from ${JSON.stringify(storeSource)}
        await recordWorkspaceAudit(process.env.HARNESS_ASSET_ROOT, databaseUrlFile(${JSON.stringify(prefix)}), {
          actor: 'fixture', action: 'account/password-change', objectKind: 'platform-account', objectId: 'test-account', outcome: 'tested',
        })
        writeFileSync(${JSON.stringify(auditMarker)}, '目标根账号审计写入成功')
        process.exitCode = 17
      `)
      writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${auditProbe}"\n`, { mode: 0o755 })
      const auditOnlyFailure = run()
      assert.notEqual(auditOnlyFailure.status, 0)
      assert.match(auditOnlyFailure.stderr, /已恢复原定位/)
      assert.equal(readFileSync(auditMarker, 'utf8'), '目标根账号审计写入成功')
      assert.equal(databaseUrlFile(prefix), local.appUrlFile)
      const auditOnlyEvents = await listWorkspaceAudit(fromDataRoot, local.appUrlFile)
      assert.ok(auditOnlyEvents.some(event => event.action === 'account/password-change'))
      const auditOnlyMoves = auditOnlyEvents.filter(event => event.action === 'relocate').map(event => event.id)
      assert.equal(auditOnlyMoves.length, 2)

      setEnvironment({ root: prefix, entries: [`HEP_DATA_ROOT=${fromDataRoot}`, 'HEP_INSTANCE_PG_ENABLED=true'] })

      writeFileSync(launcher, '#!/bin/sh\nexit 17\n', { mode: 0o755 })
      const failed = run()
      assert.notEqual(failed.status, 0)
      assert.match(failed.stderr, /已恢复原定位/)
      assert.equal(databaseUrlFile(prefix), local.appUrlFile)
      assert.equal(existsSync(dataRoot), false)
      assert.equal((await listInstances(fromDataRoot, local.appUrlFile)).length, 1)
      const routeCache = join(fromDataRoot, '.hep/state/platform-service/gateway-routes.json')
      const previousProjection = readFileSync(routeCache, 'utf8')
      assert.equal(JSON.parse(previousProjection).root, fromDataRoot)

      const previousAudit = await listWorkspaceAudit(fromDataRoot, local.appUrlFile)
      const assertUnchanged = async () => {
        assert.equal(existsSync(dataRoot), false)
        assert.equal(databaseUrlFile(prefix), local.appUrlFile)
        assert.equal(readFileSync(routeCache, 'utf8'), previousProjection)
        assert.deepEqual(await listWorkspaceAudit(fromDataRoot, local.appUrlFile), previousAudit)
      }
      mkdirSync(deploy, { recursive: true })
      writeFileSync(join(deploy, 'package.json'), JSON.stringify({ name: '@harness-engineering-platform/hep-deploy', type: 'module',
        exports: { './postgres-projections': './postgres-projections.mts' } }))
      const missing = run()
      assert.notEqual(missing.status, 0)
      assert.match(missing.stderr, /目标程序缺少 PostgreSQL 投影入口实体文件/u)
      assert.equal(existsSync(legacyProjections), true)
      await assertUnchanged()

      mkdirSync(dirname(modernWorkspaceRelocation), { recursive: true })
      writeFileSync(join(persistence, 'package.json'), JSON.stringify({ name: '@harness-engineering-platform/hep-persistence-postgres', type: 'module',
        exports: { './workspace-relocation': workspaceContract } }))
      const missingWorkspace = run()
      assert.notEqual(missingWorkspace.status, 0)
      assert.match(missingWorkspace.stderr, /ERR_MODULE_NOT_FOUND/u)
      assert.ok(missingWorkspace.stderr.includes(modernWorkspaceRelocation), missingWorkspace.stderr)
      assert.equal(existsSync(legacyWorkspaceRelocation), true)
      await assertUnchanged()

      rmSync(legacyProjections)
      rmSync(legacyWorkspaceRelocation)
      writeFileSync(modernWorkspaceRelocation, workspaceForwarder)
      writeFileSync(modernProjections, projectionForwarder)
      writeFileSync(launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const moved = spawnSync(process.execPath, ['--input-type=module-typescript', '-', JSON.stringify(options)],
        { ...childOptions, input: relocationStdin() })
      assert.equal(moved.status, 0, moved.stderr)
      const current = corePostgresPaths(dataRoot, id)
      assert.equal(databaseUrlFile(prefix), current.appUrlFile)
      assert.equal((await inspectStore(current.appUrlFile)).state, 'ready')
      assert.equal((await listInstances(dataRoot, current.appUrlFile))[0].payload.name, 'check')
      assert.equal(JSON.parse(readFileSync(join(dataRoot, '.hep/state/platform-service/gateway-routes.json'))).root, dataRoot)
      const relocationEvents = (await listWorkspaceAudit(dataRoot, current.appUrlFile)).filter(event => event.action === 'relocate')
      assert.ok(auditOnlyMoves.every(id => relocationEvents.some(event => event.id === id)))
      assert.equal(relocationEvents.length, auditOnlyMoves.length + 3)
      assert.equal(JSON.parse(run().stdout).status, 'unchanged')
    } finally { purgeCorePostgres(local, image) }
  })

test('迁移计划拒绝覆盖、嵌套和缺失安装身份，dry-run 不修改文件', async t => {
  const options = fixture(t)
  const original = readFileSync(join(options.prefix, 'bin/hep-env.sh'), 'utf8')
  assert.equal(planRelocation(options).mode, 'rename')
  assert.equal((await relocate({ ...options, dryRun: true })).status, 'planned')
  assert.equal(existsSync(options.dataRoot), false)
  assert.equal(sha256File(join(options.prefix, 'bin/hep-env.sh')), sha256Text(original))
  assert.equal(existsSync(join(options.prefix, '.hep/state/deploy-relocations')), false)
  writeFileSync(join(options.prefix, 'bin/hep-env.sh'), "export HARNESS_ASSET_ROOT=wrong\n")
  await assert.rejects(relocate({ ...options, dryRun: true }), /启动定位不一致/)
  writeFileSync(join(options.prefix, 'bin/hep-env.sh'), original)
  assert.throws(() => planRelocation({ ...options, dataRoot: join(options.fromDataRoot, 'nested') }), /相互独立/)
  mkdirSync(options.dataRoot)
  writeFileSync(join(options.dataRoot, 'user-file'), 'keep')
  assert.throws(() => planRelocation(options), /已占用/)
  assert.equal(readFileSync(join(options.dataRoot, 'user-file'), 'utf8'), 'keep')
  rmSync(join(options.prefix, '.hep/state/installation.json'))
  assert.throws(() => planRelocation(options), /缺少安装清单/)
})

test('持久 bind 挂载转义路径、声明源挂载依赖、重复执行不重复写入且拒绝冲突', () => {
  const before = 'LABEL=storage /srv/storage ext4 defaults 0 2\n'
  const after = fstabForBind(before, '/srv/storage/old data', '/root/new data')
  assert.match(after, /old\\040data \/root\/new\\040data none bind,x-systemd.requires-mounts-for=/)
  assert.equal(fstabForBind(after, '/srv/storage/old data', '/root/new data'), after)
  assert.throws(() => fstabForBind('/different /root/new\\040data none bind 0 0\n', '/srv/storage/old data', '/root/new data'), /冲突/)
})

test('prepare 失败恢复原目录、启动定位、工作区历史和管理 Profile', async t => {
  const options = fixture(t)
  const managerHome = join(options.fromDataRoot, '.hep/state/platform-home')
  const profile = join(managerHome, 'profiles/harness-platform')
  const overlay = '[]\n', nextOverlay = '[{id: changed}]\n'
  const sources = text => JSON.stringify({ schemaVersion: 1, extensions: [], overlaySha256: sha256Text(text) })
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'harness-platform.patch.yml'), overlay)
  writeFileSync(join(profile, 'harness-platform.sources.json'), sources(overlay), { mode: 0o600 })
  writeFileSync(join(options.prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), `#!/bin/sh
set -eu
test "$1" = prepare
profile="$HARNESS_ASSET_ROOT/.hep/state/platform-home/profiles/harness-platform"
printf '%s\\n' '${nextOverlay.trimEnd()}' > "$profile/harness-platform.patch.yml"
printf '%s' '${sources(nextOverlay)}' > "$profile/harness-platform.sources.json"
exit 9
`, { mode: 0o755 })
  const workspace = readFileSync(join(options.fromDataRoot, 'workspace.json'), 'utf8')
  const environmentFile = join(options.prefix, 'bin/hep-env.sh')
  const originalEnvironment = sha256File(environmentFile)
  // 以独立子进程 HOME 避免触碰开发用户的真实定位文件。
  const { fileURLToPath } = await import('node:url')
  const module = fileURLToPath(new URL('../relocate.mts', import.meta.url))
  const code = `import {relocate} from ${JSON.stringify(module)}; try {await relocate(${JSON.stringify(options)})} catch (e) {console.log(e.message)}`
  const env = { ...process.env, HOME: join(options.prefix, 'test-home'), XDG_CONFIG_HOME: join(options.prefix, 'test-home/.config'),
    HARNESS_ASSET_ROOT: options.fromDataRoot, HARNESS_MANAGER_DSH_HOME: managerHome }
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.match(result, /已恢复原定位/)
  assert.equal(realpathSync(options.fromDataRoot), options.fromDataRoot)
  assert.equal(existsSync(options.dataRoot), false)
  assert.equal(readFileSync(join(options.fromDataRoot, 'workspace.json'), 'utf8'), workspace)
  assert.equal(sha256File(environmentFile), originalEnvironment)
  assert.equal(readFileSync(join(profile, 'harness-platform.patch.yml'), 'utf8'), overlay)
  const restoredSources = join(profile, 'harness-platform.sources.json')
  assert.equal(readFileSync(restoredSources, 'utf8'), sources(overlay))
  assert.equal(statSync(restoredSources).mode & 0o777, 0o600)
  const { readdirSync } = await import('node:fs')
  const backup = join(options.prefix, '.hep/state/deploy-relocations', readdirSync(join(options.prefix, '.hep/state/deploy-relocations'))[0])
  assert.equal(JSON.parse(readFileSync(join(backup, 'receipt.json'))).status, 'rolled-back')
  assert.equal(statSync(backup).mode & 0o777, 0o700)
  assert.equal(statSync(join(backup, '0')).mode & 0o777, 0o600)
  assert.match(readFileSync(join(backup, 'lifecycle.log'), 'utf8'), /prepare 失败/)
  assert.equal(statSync(join(backup, 'lifecycle.log')).mode & 0o777, 0o600)
})

test('同文件系统迁移保留 inode、历史 Session 和挂载别名，重复执行幂等', async t => {
  const options = fixture(t)
  writeFileSync(join(options.prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const header = '{"type":"session/header","cwd":"/historical/data"}\n'
  writeFileSync(join(options.fromDataRoot, 'session-history'), header)
  const inode = statSync(options.fromDataRoot).ino
  const { fileURLToPath } = await import('node:url')
  const module = fileURLToPath(new URL('../relocate.mts', import.meta.url))
  const code = `import {relocate} from ${JSON.stringify(module)}; console.log(JSON.stringify(await relocate(${JSON.stringify(options)}))); console.log(JSON.stringify(await relocate(${JSON.stringify(options)})))`
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, HOME: join(options.prefix, 'test-home'), XDG_CONFIG_HOME: join(options.prefix, 'test-home/.config') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const reports = result.trim().split('\n').map(JSON.parse)
  assert.equal(reports[0].status, 'relocated')
  assert.equal(reports[1].status, 'unchanged')
  assert.equal(statSync(options.dataRoot).ino, inode)
  assert.equal(realpathSync(options.fromDataRoot), options.dataRoot)
  assert.equal(readFileSync(join(options.dataRoot, 'session-history'), 'utf8'), header)
  assert.deepEqual(JSON.parse(readFileSync(join(options.dataRoot, 'workspace.json'))).legacyRoots, ['/historical/data', options.fromDataRoot])
  assert.equal(JSON.parse(readFileSync(join(options.prefix, 'test-home/.config/harness-engineering-platform/workspace.json'))).assetRoot, options.dataRoot)
})

test('远端工具源码可由安装器 Node 以 TypeScript stdin 执行，参数含空格不改变路径', async t => {
  const options = fixture(t)
  const result = execFileSync(process.execPath, ['--input-type=module-typescript', '-', JSON.stringify({ ...options, dryRun: true })],
    { input: relocationStdin(), encoding: 'utf8' })
  assert.equal(JSON.parse(result).dataRoot, options.dataRoot)
  assert.equal(JSON.parse(result).status, 'planned')
  assert.equal(existsSync(options.dataRoot), false)
})

test('中断迁移按匹配回执恢复平台，核对原生工作区和会话后才标记完成', async t => {
  const options = fixture(t)
  const { fileURLToPath } = await import('node:url')
  const module = fileURLToPath(new URL('../relocate.mts', import.meta.url))
  writeFileSync(join(options.prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const code = `
    import { relocate } from ${JSON.stringify(module)};
    import * as fs from 'node:fs'; import {createServer} from 'node:http';
    const options=${JSON.stringify(options)};
    const first=await relocate(options);
    const receipt=first.backup+'/receipt.json';
    fs.writeFileSync(receipt,JSON.stringify({...first,status:'recovery-required',sessionsPreserved:1,sessionIds:['kept'],platform:{host:'127.0.0.1',port:18121,publicUrl:'http://public.example/hep/'}}));
    fs.mkdirSync(options.prefix+'/.hep/state/deploy-relocations/unfinished-backup');
    const credentials=options.dataRoot+'/.hep/state/credentials';fs.mkdirSync(credentials,{recursive:true});
    fs.writeFileSync(credentials+'/admin.json',JSON.stringify({username:'test-user',password:'test-password'}));
    const storage=${JSON.stringify(join(options.prefix, '..', 'platform-manager-dsh-home', 'storages'))};fs.mkdirSync(storage,{recursive:true});
    fs.writeFileSync(storage+'/workspace.json',JSON.stringify({global:{workspaceIds:['one']},tables:{workspaces:{one:{path:options.dataRoot}}}}));
    const server=createServer((req,res)=>{if(req.url==='/login'){res.writeHead(303,{'set-cookie':'test-session=fixture'});res.end()}else{res.setHeader('content-type','application/json');res.end(JSON.stringify({result:{ok:true,value:{items:[{sessionId:'kept',running:false}]}}}))}});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const flag=options.prefix+'/started';
    // fixture 使用首次导入的生命周期模块；其函数每次读取标记。
    globalThis.__relocationTestState={flag,url:'http://127.0.0.1:'+server.address().port+'/'};
    fs.writeFileSync(options.prefix+'/packages/tooling/hep-deploy/platform-support/dsh-platform','#!/bin/sh\\nprintf "%s\\\\n" "$*" > "'+options.prefix+'/start-args"\\ntouch "'+flag+'"\\n',{mode:0o755});
    try{const result=await relocate({...options,resume:true});console.log(JSON.stringify(result))}finally{server.closeAllConnections();server.close()}
  `
  writeFileSync(join(options.prefix, 'platform/lifecycle.mts'), `import {existsSync} from 'node:fs'; export const managedState=()=>{const s=globalThis.__relocationTestState;return s&&existsSync(s.flag)?{pid:123,host:'127.0.0.1',port:1,url:s.url}:undefined}; export const ownsPort=()=>true`)
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, HOME: join(options.prefix, 'test-home'), XDG_CONFIG_HOME: join(options.prefix, 'test-home/.config') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const report = JSON.parse(result)
  assert.equal(report.status, 'relocated')
  assert.equal(report.resumed, true)
  assert.equal(report.sessionsPreserved, 1)
  assert.equal(readFileSync(join(options.prefix, 'start-args'), 'utf8').trim(), 'start --host 127.0.0.1 --port 18121 --public-url http://public.example/hep/')
})

test('启动后的连接错误保留新数据与平台，按回执继续核对而不回滚', async t => {
  const options = fixture(t)
  const { fileURLToPath } = await import('node:url')
  const module = fileURLToPath(new URL('../relocate.mts', import.meta.url))
  writeFileSync(join(options.prefix, 'platform/lifecycle.mts'), 'export const managedState=()=>({pid:123,host:"127.0.0.1",port:18121,url:"http://fixture.invalid/"}); export const ownsPort=()=>true')
  writeFileSync(join(options.prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), '#!/bin/sh\nprintf "%s\\n" "$1" >> "' + join(options.prefix, 'commands') + '"\n', { mode: 0o755 })
  mkdirSync(join(options.fromDataRoot, '.hep/state/credentials'), { recursive: true })
  writeFileSync(join(options.fromDataRoot, '.hep/state/credentials/admin.json'), JSON.stringify({ username: 'test-user', password: 'test-password' }))
  const code = `
    import {relocate} from ${JSON.stringify(module)};
    let calls=0;
    globalThis.fetch=async()=>{calls++;if(calls===1)return {status:303,headers:{getSetCookie:()=>['test=fixture']}};if(calls===2)return {status:200,json:async()=>({result:{ok:true,value:{items:[{sessionId:'kept',running:false}]}}})};throw new TypeError('fetch failed')};
    try{await relocate(${JSON.stringify(options)})}catch(e){console.log(e.message)}
  `
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, HOME: join(options.prefix, 'test-home'), XDG_CONFIG_HOME: join(options.prefix, 'test-home/.config') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.match(result, /--resume/)
  assert.equal(realpathSync(options.fromDataRoot), options.dataRoot)
  assert.equal(readFileSync(join(options.prefix, 'commands'), 'utf8'), 'stop\nprepare\nstart\n')
  const { readdirSync } = await import('node:fs')
  const backup = join(options.prefix, '.hep/state/deploy-relocations', readdirSync(join(options.prefix, '.hep/state/deploy-relocations'))[0])
  const receipt = JSON.parse(readFileSync(join(backup, 'receipt.json')))
  assert.equal(receipt.status, 'recovery-required')
  assert.deepEqual(receipt.sessionIds, ['kept'])
  assert.equal(receipt.platform.port, 18121)
})
