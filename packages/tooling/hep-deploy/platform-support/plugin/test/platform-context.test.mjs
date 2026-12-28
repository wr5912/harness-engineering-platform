import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { readDshSourceLock } from '../../../../../host/hep-context/contracts/source-lock.ts'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { overrideProgramRoot } from '../../../../../../tests/support/testkit.mts'

test('原生 Loader 管理同一作用域的可信平台上下文', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-context-'))
  const managerWorkspace = join(directory, 'manager-workspace')
  const dataRoot = join(managerWorkspace, 'harness-engineering-platform-data')
  const business = join(managerWorkspace, 'business-agents')
  const home = join(directory, 'platform-manager-dsh-home')
  const program = join(directory, 'program')
  for (const path of [dataRoot, business, home]) mkdirSync(path, { recursive: true })
  mkdirSync(program)
  symlinkSync(new URL('../../../../../../runtime', import.meta.url), join(program, 'runtime'), 'dir')
  const restoreProgramRoot = overrideProgramRoot(program)
  const descriptor = join(dataRoot, 'workspace.json')
  const writeWorkspace = id => writeFileSync(descriptor, JSON.stringify({ schemaVersion: 1, id }))
  writeWorkspace('workspace-main')
  const env = { HARNESS_ASSET_ROOT: dataRoot, HARNESS_MANAGER_DSH_HOME: home,
    HARNESS_MANAGER_WORKSPACE_ROOT: '', HARNESS_BUSINESS_AGENTS_ROOT: '', XDG_CONFIG_HOME: join(directory, 'xdg') }
  const backup = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    restoreProgramRoot()
    rmSync(directory, { recursive: true, force: true })
    for (const key of Object.keys(env)) {
      if (backup[key] === undefined) delete process.env[key]
      else process.env[key] = backup[key]
    }
  })
  await root.plugin(Loader)
  const loaded = await root.loader.create({
    id: 'hep-context', name: new URL('../../../../../host/hep-context/lib/index.js', import.meta.url).pathname,
  })
  await root.loader.await()
  assert.equal(root.loader.resolve(loaded).fiber.state, 2)
  const { createPlatformContext } = await import('../../../../../host/hep-context/lib/index.js')
  assert.throws(() => createPlatformContext('manager-workspace'), /绝对路径/)
  const current = root.platformContext
  assert.equal(current.dataRoot, dataRoot)
  assert.deepEqual(current.describe(), {
    workspace: { id: 'workspace-main', root: dataRoot, legacyRoots: [] },
    managerWorkspaceRoot: managerWorkspace,
    managerHome: home,
    programRoot: programRoot(),
    dataRoot,
  })
  assert.equal(current.resolveBusinessRoot(), business)
  assert.throws(() => current.resolveBusinessRoot(business), /未登记/)
  assert.throws(() => current.resolveBusinessRoot('business-agents', 'workspace-other'), /不属于当前工作区/)
  const { repository, tree, commit, cli_version: cliVersion } = readDshSourceLock(programRoot())
  assert.deepEqual(current.runtimeCompatibility(), { repository, tree, commit, cliVersion })

  const foreign = join(directory, 'other-workspace', 'business-agents')
  mkdirSync(foreign, { recursive: true })
  renameSync(business, join(managerWorkspace, 'business.saved'))
  symlinkSync(foreign, business, 'dir')
  assert.throws(() => current.resolveBusinessRoot(), /真实目录/)
  const wrongDataRoot = join(directory, 'data-link')
  symlinkSync(dataRoot, wrongDataRoot, 'dir')
  assert.throws(() => createPlatformContext(wrongDataRoot), /真实目录/)
  writeWorkspace('workspace-other')
  assert.throws(() => current.describe(), /与启动绑定不一致/)
  writeWorkspace('workspace-main')
  root.loader.remove(loaded)
  await root.loader.await()
  assert.equal(root.platformContext, undefined)
})
