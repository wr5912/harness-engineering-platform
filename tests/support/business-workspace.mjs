import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareResilienceProgram } from './resilience-program.mts'
import { candidateDigest } from '../../packages/host/hep-assets/contracts/candidate-files.ts'

const program = fileURLToPath(new URL('../../', import.meta.url))
const contractProvider = process.env.HARNESS_BUSINESS_AGENTS_ROOT
  ?? fileURLToPath(new URL('../../../manager-workspace/business-agents/', import.meta.url))
const write = (file, content) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content) }

export function isolateBusinessEnvironment(test, { workspaceDependencies = false } = {}) {
  const activated = { ...process.env }
  const environments = new WeakMap()
  test.beforeEach(t => {
    const previous = { ...process.env }
    const home = mkdtempSync(join(tmpdir(), 'business-test-home-'))
    environments.set(t, { previous, home })
    for (const key of Object.keys(process.env)) if (/^(?:HARNESS_|HEP_|DSH_|XDG_)/.test(key) || /(?:_API_KEY|_TOKEN)$/.test(key)) delete process.env[key]
    for (const key of ['HEP_NODE', 'HEP_PYTHON', 'HARNESS_NODE', 'HARNESS_PYTHON']) if (activated[key]) process.env[key] = activated[key]
    process.env.HOME = home
    process.env.XDG_CONFIG_HOME = join(home, '.config')
    // 运行源码与本次测试共用，安装配置和 PostgreSQL 登记只能来自测试私有根。
    const privateProgram = join(home, 'program')
    mkdirSync(privateProgram)
    prepareResilienceProgram(privateProgram, program, { workspaceDependencies })
    process.env.HARNESS_PROGRAM_ROOT = privateProgram
  })
  test.afterEach(t => {
    const environment = environments.get(t)
    if (!environment) return
    try {
      rmSync(environment.home, { recursive: true, force: true })
    } finally {
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, environment.previous)
      environments.delete(t)
    }
  })
}

export function writeNativeHarnessFixture(business, agent, id, { name = '固定测试身份', profile = 'web', credentialEnvironmentKeys } = {}) {
  const contract = 'contract/asset-contract.v3.schema.json'
  write(join(business, contract), readFileSync(join(contractProvider, contract)))
  const home = 'dsh-home'
  const directory = join(agent, home, 'profiles', profile)
  const bundle = `fixture-${id}-harness`
  const credentials = credentialEnvironmentKeys === undefined ? '' : `credential_environment_keys: ${JSON.stringify(credentialEnvironmentKeys)}\n`
  write(join(agent, 'harness.yaml'), `schema_version: '3.0'\nagent: {id: ${id}, name: ${name}}\nloadable_assets: {home: ${home}, profile: ${profile}, preset_id: ${id}}\n${credentials}`)
  write(join(agent, home, 'AGENTS.md'), '# 固定测试角色\n')
  write(join(directory, 'package.json'), JSON.stringify({ name: `fixture-${id}-profile`, private: true,
    dependencies: { [bundle]: 'link:./harness-bundle' }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', `@deepseek-ai/dsh-${profile}-app`, bundle] } } }))
  write(join(directory, 'cordis.patch.yml'), '[]\n')
  write(join(directory, 'harness-bundle/package.json'), JSON.stringify({ name: bundle, private: true, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  write(join(directory, 'harness-bundle/cordis.patch.yml'), JSON.stringify([
    { name: 'cordis:include', config: { path: `./presets/${id}/agent.cordis.yml` } },
  ]))
  write(join(directory, 'harness-bundle/presets', id, 'agent.cordis.yml'), JSON.stringify([
    { name: '@deepseek-ai/dsh-agent-preset', config: { id, plugins: [] } },
  ]))
}

function writeLegacyHarnessFixture(agent, id) {
  write(join(agent, 'harness.yaml'), `schema_version: '1.0'\nagent: {id: ${id}, name: 固定测试身份}\nloadable_assets:\n  workspace: dsh/workspace\n  preset_root: dsh/presets\n  managed_root: dsh/managed\n  preset_id: ${id}\n  preset_file: ${id}/agent.cordis.yml\n  profile_patch: dsh/managed/main.patch.yml\ncredential_environment_keys: []\n`)
  write(join(agent, 'dsh/workspace/AGENTS.md'), '# 固定测试角色\n\n只读取固定示例资料。\n')
  write(join(agent, `dsh/presets/${id}/agent.cordis.yml`), '[]\n')
  write(join(agent, 'dsh/managed/main.patch.yml'), '[]\n')
}

/** 数据根和业务 Git 仓分别创建，当前资产与冻结 Run 身份均可追溯。 */
export function createBusinessRepository(root, { id = 'alpha', tag, dirty = false, nativeVersion = '3.0',
  profile = 'web', credentialEnvironmentKeys, business = join(root, 'business-agents'), managerHome = join(root, 'platform-manager-dsh-home') } = {}) {
  const agent = join(business, 'agents', id)
  write(join(business, 'manifest.yaml'), `schema_version: 1\nagents:\n- {agent_id: ${id}, path: agents/${id}, status: active}\n`)
  if (nativeVersion === '1.0') writeLegacyHarnessFixture(agent, id)
  else writeNativeHarnessFixture(business, agent, id, { profile, credentialEnvironmentKeys })
  const git = args => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], { cwd: business, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git(['init', '-b', 'main']); git(['config', 'user.name', 'Fixture']); git(['config', 'user.email', 'fixture@example.invalid'])
  git(['add', '.']); git(['commit', '-m', '固定业务来源'])
  if (tag) git(['tag', tag])
  if (dirty) write(join(agent, 'notes.md'), '# 当前工作树说明\n')
  const commit = git(['rev-parse', 'HEAD'])
  const source = `business:${id}${tag ? '@' + encodeURIComponent(tag) : ''}`
  write(join(root, 'config/repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [{ id: 'business-agents', path: business }] }))
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_BUSINESS_AGENTS_ROOT = business
  if (!existsSync(join(root, 'workspace.json'))) write(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-zz-test' }))
  process.env.HARNESS_MANAGER_DSH_HOME = managerHome
  mkdirSync(managerHome, { recursive: true })
  return { root, business, agent, source, commit, git,
    sourceVersion: { candidate_sha256: candidateDigest(agent), git_version: { commit, dirty: Boolean(git(['status', '--porcelain'])) } } }
}

export function runManifest(runId, { source = 'business:alpha', agentId = 'alpha', status = 'completed', ...values } = {}) {
  return Object.entries({ schema_version: '2.0', run_id: runId, agent_id: agentId, source_id: source, experiment_id: source,
    status, baseline_ref: 'none:first-business-run', evaluation_ref: `agents/${agentId}/evaluation.md`, ...values })
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n') + '\n'
}

export function workspaceSnapshot(root) {
  const entries = []
  function visit(path, relative) {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) entries.push([relative, 'link', readlinkSync(path)])
    else if (stat.isDirectory()) {
      entries.push([relative, 'directory', stat.mode & 0o777])
      for (const name of readdirSync(path).sort()) visit(join(path, name), relative ? `${relative}/${name}` : name)
    } else entries.push([relative, stat.mode & 0o777, readFileSync(path).toString('base64')])
  }
  if (existsSync(root)) visit(root, '')
  return entries
}

export async function assertRetiredActions(t, rpc, roots, actions, payload = {}) {
  for (const action of actions) await t.test(action, async () => {
    const before = roots.map(workspaceSnapshot)
    const result = await rpc(action, payload)
    assert.equal(result.ok, false, action)
    assert.equal(result.error.code, 'retired', JSON.stringify(result))
    assert.match(result.error.message, /business-agents/)
    assert.deepEqual(roots.map(workspaceSnapshot), before, `${action} 不得写入资产或运行状态`)
  })
}
