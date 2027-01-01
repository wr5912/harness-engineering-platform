import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { currentHarnessContractPath } from '../../../host/hep-assets/contracts/business-asset-contract.ts'
import { declaredBusinessAgentsRoot } from '../../../host/hep-context/contracts/workspace.ts'
import { candidateDigest, digest, externalTreeDigest, sortedJson, validateEvidenceRef } from './run-record-files.mts'
import { assertDirectModelAvailable, modelPolicy } from './run-record-policy.mts'

const program = resolve(import.meta.dirname, '../../../..')
const cli = join(import.meta.dirname, 'run-record.mts')
const adjacentData = join(program, '../manager-workspace/harness-engineering-platform-data')
const business = declaredBusinessAgentsRoot(process.env.HARNESS_ASSET_ROOT ?? adjacentData) ?? join(adjacentData, '../business-agents')
const nativeHarnessSchema = join(business, currentHarnessContractPath)
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const runId = () => 'run-' + randomUUID()
const source = 'business:zz-test-run'
const caseId = 'U-BASIC-001'
const init = ['init', '--source', source, '--case', caseId, '--executor', 'browser', '--review-mode', 'none']

function write(root, path, content) {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

function git(root, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function commitFixture(root) {
  git(root, 'init', '-q')
  git(root, 'add', '.')
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')
}

function fixture(t) {
  const temporary = mkdtempSync(join(tmpdir(), 'hep-run-record-'))
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const data = join(temporary, 'data'), business = join(temporary, 'business-agents'), service = join(temporary, 'service')
  const agent = join(business, 'agents', 'zz-test-run')
  mkdirSync(service)
  for (const child of ['platform', 'runtime', 'node_modules']) symlinkSync(join(program, child), join(service, child), 'dir')
  for (const child of ['package.json', 'evaluation-io.mts', 'instance-io.mts']) {
    const name = 'apps/cli/' + child
    write(service, name, readFileSync(join(program, name)))
  }
  write(data, 'workspace.json', JSON.stringify({ schemaVersion: 1, id: 'workspace-' + randomUUID() }))
  write(data, '.gitignore', '.hep/state/\nevolution/runs/\n')
  write(data, 'config/repositories.json', JSON.stringify({ repositories: [{ id: 'business-agents', path: business }] }))
  write(business, 'manifest.yaml', 'agents:\n- agent_id: zz-test-run\n  path: agents/zz-test-run\n  status: active\n')
  write(agent, 'evaluation.md', '# 评测\n\n#### U-BASIC-001 固定输入\n\n**用户输入**\n\n> 原始问题\n\n**预期**\n\n原始回答\n')
  write(agent, 'harness.yaml', "schema_version: '1.0'\nagent:\n  id: zz-test-run\nloadable_assets:\n  workspace: dsh/workspace\n  preset_root: dsh/presets\n  managed_root: dsh/managed\n  preset_id: zz-test-run\n  preset_file: zz-test-run/agent.cordis.yml\n  profile_patch: dsh/managed/agent.patch.yml\ncredential_environment_keys: []\nrole_instructions:\n  zz-test-run: dsh/workspace/AGENTS.md\n")
  write(agent, 'dsh/workspace/AGENTS.md', '测试来源说明。\n')
  write(agent, 'dsh/workspace/.env', '# DSH Bootstrap environment is supplied only by the invoking container environment.\n')
  write(agent, 'dsh/presets/zz-test-run/agent.cordis.yml', '[]\n')
  write(agent, 'dsh/managed/agent.patch.yml', '[]\n')
  const role = '# 原始本地声明\r\nruntime_capabilities:\r\n  local_tools: []\r\n  local_model_routes: []\r\n'
  write(agent, 'dsh/managed/role-tool-matrix.yaml', role)
  commitFixture(data)
  commitFixture(business)
  const environment = { ...process.env, HEP_ROOT: program, HARNESS_PROGRAM_ROOT: program, HEP_DATA_ROOT: data, HARNESS_ASSET_ROOT: data,
    HARNESS_BUSINESS_AGENTS_ROOT: business, HARNESS_PLATFORM_SERVICE_ROOT: service }
  for (const key of ['HEP_DATABASE_URL_FILE', 'HEP_EVALUATION_PG_ENABLED', 'HARNESS_EVAL_RUN_ID', 'HARNESS_EVAL_REQUEST_SHA256', 'HARNESS_EVAL_JOB_ID']) delete environment[key]
  const command = args => [cli, '--repo', data, ...args]
  const call = (args, input, override = {}) => spawnSync(process.execPath, command(args), { cwd: data, env: { ...environment, ...override }, input, encoding: 'utf8', timeout: 30_000 })
  const ok = (...args) => {
    const result = call(args)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const parallel = (args, input) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, command(args), { cwd: data, env: environment, stdio: ['pipe', 'pipe', 'pipe'] })
    let output = '', error = ''
    child.stdout.on('data', bytes => output += bytes)
    child.stderr.on('data', bytes => error += bytes)
    child.once('error', reject)
    child.once('close', status => resolve({ status, output, error }))
    child.stdin.end(input)
  })
  return { data, agent, role, service, environment, call, ok, parallel, directory: id => join(data, 'evolution/runs', id) }
}

function trial(id, overrides = {}) {
  return { run_id: id, trial_id: 'trial-one', input_id: caseId, execution_status: 'completed', verdict: 'passed',
    observation: '本地固定证据', evidence_ref: 'evidence/receipt.txt', ...overrides }
}

test('Run 存储只装载所选程序根的当前或历史入口，并冻结其实际字节', t => {
  const temporary = mkdtempSync(join(tmpdir(), 'hep-evaluation-io-'))
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const data = join(temporary, 'data'), current = join(temporary, 'current'), history = join(temporary, 'history')
  mkdirSync(data)
  const descriptor = 'apps/cli/package.json', modern = 'apps/cli/evaluation-io.mts', legacy = 'packages/tooling/hep-deploy/platform-support/store/evaluation-io-cli.mts'
  const registration = 'apps/cli/instance-io.mts', oldRegistration = 'packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts'
  const declaration = JSON.stringify({ exports: { './evaluation-io': './evaluation-io.mts', './instance-io': './instance-io.mts' } })
  write(current, descriptor, declaration)
  const modernContent = `if (process.env.HEP_ROOT !== ${JSON.stringify(current)} || process.argv[2] !== 'mode') process.exit(23)
console.log('true')\n`
  const historic = "console.log('false')\n"
  write(current, modern, modernContent)
  write(current, registration, 'export const registration = "current"\n')
  write(current, legacy, 'process.exit(24)\n')
  write(history, legacy, historic)
  write(history, oldRegistration, 'export const registration = "historical"\n')
  const probe = service => spawnSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', `
    import { runsRoot, evaluationImplementation } from ${JSON.stringify(pathToFileURL(cli).href)};
    console.log(JSON.stringify({ runs: runsRoot(${JSON.stringify(data)}), files: evaluationImplementation() }));
  `], { cwd: data, encoding: 'utf8', timeout: 15_000, env: { ...process.env, HEP_ROOT: program,
    HARNESS_PROGRAM_ROOT: program, HEP_DATA_ROOT: data, HARNESS_ASSET_ROOT: data, HARNESS_PLATFORM_SERVICE_ROOT: service } })
  const fromCurrent = probe(current)
  assert.equal(fromCurrent.status, 0, fromCurrent.stderr)
  const active = JSON.parse(fromCurrent.stdout)
  assert.equal(active.runs, join(data, '.hep/state', 'evaluation-staging'))
  assert.equal(active.files['service/' + modern], digest(modernContent))
  assert.equal(active.files['service/' + descriptor], digest(declaration))
  assert.equal(active.files['service/' + registration], digest(readFileSync(join(current, registration))))
  assert.equal(Object.hasOwn(active.files, 'service/' + legacy), false)
  for (const path of [
    'packages/host/hep-evaluation/contracts/evaluation-file.ts', 'packages/host/hep-evaluation/contracts/run-evidence-files.ts',
    'packages/host/hep-context/contracts/temporary-gc-tree.ts',
  ]) {
    assert.equal(active.files[path], digest(readFileSync(join(program, path))))
  }
  for (const name of ['instance-load-observer.ts', 'standalone/plugin-observation.mts']) {
    const adapter = join(program, 'packages/runtime/hep-business-runtime/adapter', name)
    assert.equal(active.files[name], digest(readFileSync(adapter)))
  }
  const fromHistory = probe(history)
  assert.equal(fromHistory.status, 0, fromHistory.stderr)
  const fallback = JSON.parse(fromHistory.stdout)
  assert.equal(fallback.runs, join(data, 'evolution/runs'))
  assert.equal(fallback.files['service/' + legacy], digest(historic))
  assert.equal(Object.hasOwn(fallback.files, 'service/' + modern), false)
  assert.equal(fallback.files['service/' + oldRegistration], digest(readFileSync(join(history, oldRegistration))))
  assert.equal(readFileSync(join(history, legacy), 'utf8'), historic)

  for (const target of [null, '../other.mts']) {
    write(current, descriptor, JSON.stringify({ exports: { './evaluation-io': target } }))
    const rejected = probe(current)
    assert.equal(rejected.status, 1, rejected.stderr)
    assert.match(rejected.stderr, /评测存储 CLI 入口声明无效/)
  }
  write(current, descriptor, JSON.stringify({ exports: {} }))
  const undeclared = probe(current)
  assert.equal(undeclared.status, 1, undeclared.stderr)
  assert.match(undeclared.stderr, /评测存储 CLI 入口未声明/)
  write(current, descriptor, declaration)
  rmSync(join(current, modern))
  const missing = probe(current)
  assert.equal(missing.status, 1, missing.stderr)
  assert.match(missing.stderr, /评测存储 CLI 入口缺失/)
  symlinkSync(join(history, legacy), join(current, modern))
  const foreign = probe(current)
  assert.equal(foreign.status, 1, foreign.stderr)
  assert.match(foreign.stderr, /评测存储 CLI 入口越界/)
})

test('Run CLI freezes original bytes, validates evidence, serializes repeated trials and publishes a sealed local Run', async t => {
  const fx = fixture(t), id = runId(), run = fx.directory(id)
  assert.equal(fx.ok(...init, '--run-id', id), id)
  assert.equal(existsSync(join(run, '.initialization.json')), false)
  const frozen = read(join(run, 'inputs.lock.json'))
  assert.equal(frozen.run_id, id)
  assert.equal(frozen.evaluation_cases[0].case_id, caseId)
  assert.equal(readFileSync(join(run, frozen.managed_role_snapshot), 'utf8'), fx.role)
  assert.equal(frozen.program_origin.root, program)
  const cliManifest = 'apps/cli/package.json'
  const instanceEntry = read(join(program, cliManifest)).exports['./instance-io']
  const modelRuntime = 'packages/runtime/hep-business-runtime/adapter/managed-model-runtime.mts'
  const bindingRuntime = 'packages/runtime/hep-business-runtime/adapter/model-binding-runtime.mts'
  for (const file of [cliManifest, join(dirname(cliManifest), instanceEntry), 'packages/host/hep-context/contracts/program-io.ts',
    'packages/host/hep-assets/contracts/local-capabilities.ts',
    'packages/host/hep-assets/contracts/harness-runtime.ts', 'packages/host/hep-assets/contracts/harness-preset-projection.ts',
    'packages/host/hep-assets/contracts/harness-runtime-config.ts',
    'packages/host/hep-assets/contracts/version-id.ts',
    'packages/host/hep-evaluation/contracts/model-attempts.ts', modelRuntime, bindingRuntime]) {
    assert.ok(Object.hasOwn(frozen.evaluation_implementation, file), file)
    assert.equal(frozen.evaluation_implementation[file], digest(readFileSync(join(program, file))), file)
  }
  for (const name of ['model-runtime.js', 'model-binding-runtime.js']) {
    const artifact = 'packages/tooling/hep-deploy/platform-support/plugin/lib/' + name
    const path = join(program, artifact)
    assert.equal(frozen.evaluation_implementation[artifact], existsSync(path) ? digest(readFileSync(path)) : null)
  }
  assert.equal(Object.hasOwn(frozen.evaluation_implementation, 'packages/tooling/hep-deploy/platform-support/plugin/src/models/runtime.ts'), false)
  assert.equal(Object.hasOwn(frozen.evaluation_implementation, 'packages/tooling/hep-deploy/platform-support/plugin/src/models/binding-runtime.ts'), false)
  assert.equal(Object.hasOwn(frozen.evaluation_implementation, 'packages/tooling/hep-deploy/platform-support/plugin/src/business-control/local-capabilities.ts'), false)
  assert.equal(Object.hasOwn(frozen.evaluation_implementation, 'packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts'), false)
  assert.equal(Object.hasOwn(frozen.evaluation_implementation, 'packages/tooling/hep-deploy/platform-support/store/evaluation-io-cli.mts'), false)
  for (const file of ['apps/cli/package.json', 'apps/cli/evaluation-io.mts', 'apps/cli/instance-io.mts']) {
    assert.equal(frozen.evaluation_implementation['service/' + file], digest(readFileSync(join(fx.service, file))), file)
  }
  for (const file of ['packages/tooling/hep-deploy/platform-support/plugin/src/models/harness-runtime.ts', 'packages/tooling/hep-deploy/platform-support/plugin/src/agents/version-source.ts', 'packages/tooling/hep-deploy/platform-support/plugin/src/version-id.ts']) {
    assert.equal(Object.hasOwn(frozen.evaluation_implementation, file), false, file)
  }
  assert.equal(frozen.candidate_sha256, candidateDigest(fx.agent, ['variants']))
  assert.deepEqual(frozen.harness_trees.managed, externalTreeDigest(join(fx.agent, 'dsh/managed')))
  assert.match(fx.call(['record', '--run', id, '-'], JSON.stringify(trial(id))).stderr, /material evidence/)
  write(run, 'evidence/receipt.txt', '固定业务证据\n')
  const attempts = await Promise.all(Array.from({ length: 2 }, () => fx.parallel(['record', '--run', id, '-'], JSON.stringify(trial(id)))))
  assert.deepEqual(attempts.map(result => result.status).sort(), [0, 1])
  assert.match(attempts.find(result => result.status === 1).error, /duplicated/)
  assert.match(fx.ok('gap', '--run', id, '--classification', 'method', '--title', '固定缺口', '--observed', '固定观察', '--next-step', '固定下一步'), /^gap-/)
  assert.equal(fx.ok('finalize', '--run', id, '--status', 'completed'), id)
  const summary = read(join(run, 'summary.json'))
  assert.equal(summary.effective_verdict, 'passed', JSON.stringify(summary.source_verification))
  assert.equal(summary.source_verification.status, 'matched')
  assert.equal(summary.trial_count, 1)
  assert.match(readFileSync(join(run, 'report.md'), 'utf8'), /固定缺口/)
  assert.equal(JSON.parse(fx.ok('show', '--run', id)).manifest.status, 'completed')
  assert.equal(JSON.parse(fx.ok('summary', '--run', id)).effective_verdict, 'passed')
  assert.equal(JSON.parse(fx.ok('index', '--agent', 'zz-test-run')).experiments[0].runs[0].run_id, id)
  assert.match(fx.call(['record', '--run', id, '-'], JSON.stringify(trial(id, { trial_id: 'later' }))).stderr, /finalized Run/)
})

test('原生 Harness 可省略项目种子及自定义插件，Run 仍冻结实际来源和外部输入',
  { skip: !existsSync(nativeHarnessSchema) && '该跨仓回归需要检出业务仓资产合同' }, t => {
  const fx = fixture(t), id = runId(), run = fx.directory(id)
  const profile = 'dsh-home/profiles/web', bundle = profile + '/harness-bundle'
  rmSync(join(fx.agent, 'dsh'), { recursive: true })
  write(dirname(dirname(fx.agent)), currentHarnessContractPath, readFileSync(nativeHarnessSchema))
  write(fx.agent, 'harness.yaml', "schema_version: '3.0'\nagent: {id: zz-test-run}\nloadable_assets: {home: dsh-home, profile: web, preset_id: zz-test-run}\n")
  write(fx.agent, 'dsh-home/AGENTS.md', '原生评测。\n')
  const name = 'zz-test-run-bundle'
  write(fx.agent, profile + '/package.json', JSON.stringify({ dependencies: { [name]: 'link:./harness-bundle' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name] } } }))
  write(fx.agent, bundle + '/package.json', JSON.stringify({ name, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  write(fx.agent, bundle + '/cordis.patch.yml', '- insert:\n    - id: preset-run\n      name: "@deepseek-ai/dsh-agent-preset"\n      config: {id: zz-test-run}\n')
  for (const path of [profile + '/cordis.patch.yml', bundle + '/presets/zz-test-run/agent.cordis.yml']) {
    write(fx.agent, path, '[]\n')
  }
  const withoutPlugins = runId(), emptyRun = fx.directory(withoutPlugins)
  assert.equal(fx.ok(...init, '--run-id', withoutPlugins), withoutPlugins)
  const empty = read(join(emptyRun, 'inputs.lock.json')).harness_trees
  assert.equal(empty.managed.file_count, 0)
  assert.deepEqual(empty.managed, empty.workspace)
  assert.equal(fx.ok('finalize', '--run', withoutPlugins, '--status', 'failed'), withoutPlugins)
  assert.equal(read(join(emptyRun, 'summary.json')).source_verification.status, 'matched')

  write(fx.agent, bundle + '/plugins/role-tool-matrix.yaml', fx.role)
  const fixtureBytes = '{"mode":"mock-replay"}\n'
  write(fx.agent, bundle + '/plugins/compute-workflow/fixtures.json', fixtureBytes)

  assert.equal(fx.ok(...init, '--run-id', id), id)
  const frozen = read(join(run, 'inputs.lock.json'))
  assert.deepEqual(frozen.harness_trees.workspace.directories, [])
  assert.equal(frozen.harness_trees.workspace.file_count, 0)
  assert.equal(readFileSync(join(run, 'evidence/external-inputs.json'), 'utf8'), fixtureBytes)
  assert.equal(frozen.external_inputs.fixture_sha256, digest(fixtureBytes))
  write(run, 'evidence/receipt.txt', '固定证据\n')
  assert.equal(fx.call(['record', '--run', id, '-'], JSON.stringify(trial(id))).status, 0)
  assert.equal(fx.ok('finalize', '--run', id, '--status', 'completed'), id)
  assert.equal(read(join(run, 'summary.json')).source_verification.status, 'matched')

  const seeded = runId()
  write(fx.agent, 'project/sample.txt', '任务种子\n')
  assert.equal(fx.ok(...init, '--run-id', seeded), seeded)
  assert.deepEqual(read(join(fx.directory(seeded), 'inputs.lock.json')).harness_trees.workspace,
    externalTreeDigest(join(fx.agent, 'project')))
})

test('Run CLI appends the comparison report and preserves the prior sealed evidence', t => {
  const fx = fixture(t), before = runId(), after = runId()
  const complete = (id, args) => {
    assert.equal(fx.ok(...init, '--run-id', id, ...args), id)
    write(fx.directory(id), 'evidence/receipt.txt', '固定业务证据\n')
    assert.equal(fx.call(['record', '--run', id, '-'], JSON.stringify(trial(id))).status, 0)
    assert.equal(fx.ok('finalize', '--run', id, '--status', 'completed'), id)
  }
  complete(before, [])
  const sealed = ['inputs.lock.json', 'run.yaml', 'results.jsonl', 'summary.json', 'analysis.json', 'report.md']
  const oldBytes = () => sealed.map(file => readFileSync(join(fx.directory(before), file)))
  const originals = oldBytes()
  complete(after, ['--compare-to', before])

  const report = readFileSync(join(fx.directory(after), 'report.md'))
  const markdown = report.toString('utf8')
  assert.ok(markdown.includes('## 与之前版本的对比'))
  assert.ok(markdown.includes(`[${before}](../${before}/report.md)`))
  assert.ok(markdown.includes(`[${after}](report.md)`))
  const view = JSON.parse(fx.ok('show', '--run', after))
  assert.equal(view.manifest.report_sha256, digest(report))
  assert.deepEqual(oldBytes(), originals)
  assert.equal(read(join(fx.directory(after), 'summary.json')).effective_verdict, 'passed')
})

test('preallocated identity and source mutation never overwrite or falsely pass a Run', async t => {
  const fx = fixture(t), id = runId(), run = fx.directory(id)
  const rejected = fx.call([...init, '--run-id', id], undefined, { HARNESS_EVAL_RUN_ID: runId() })
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /HARNESS_EVAL_RUN_ID/)
  assert.equal(existsSync(run), false)
  const attempts = await Promise.all(Array.from({ length: 2 }, () => fx.parallel([...init, '--run-id', id])))
  assert.deepEqual(attempts.map(result => result.status).sort(), [0, 1])
  assert.match(attempts.find(result => result.status !== 0).error, /EEXIST/)
  write(run, 'evidence/receipt.txt', '开始执行时的证据\n')
  assert.equal(fx.call(['record', '--run', id, '-'], JSON.stringify(trial(id))).status, 0)
  write(fx.agent, 'dsh/workspace/AGENTS.md', '来源在执行期间变化。\n')
  assert.equal(fx.ok('finalize', '--run', id, '--status', 'completed'), id)
  assert.equal(JSON.parse(fx.ok('show', '--run', id)).manifest.status, 'failed')
  assert.equal(read(join(run, 'summary.json')).effective_verdict, 'inconclusive')
  assert.equal(read(join(run, 'summary.json')).source_verification.reason, 'source-changed')
})

test('tree and fingerprint primitives remain deterministic with Unicode and reject filesystem escapes', t => {
  const node = mkdtempSync(join(tmpdir(), 'hep-run-digest-'))
  t.after(() => rmSync(node, { recursive: true, force: true }))
  const root = join(realpathSync(node), 'assets')
  const privateFixture = write(node, 'unowned/receipt.txt', '非 Run 证据\n')
  const file = write(root, '管道/证据.txt', '冻结内容\n')
  chmodSync(file, 0o640)
  const snapshot = externalTreeDigest(root)
  assert.equal(snapshot.files[0].mode, '0640')
  assert.equal(snapshot.files[0].sha256, digest(readFileSync(file)))
  assert.equal(sortedJson({ '🌿': '值', '\uE000': '私用' }), '{"\uE000":"私用","🌿":"值"}')
  symlinkSync(dirname(privateFixture), join(root, 'escaped'), 'dir')
  assert.throws(() => validateEvidenceRef(root, 'escaped/receipt.txt'), /material evidence/)
  assert.throws(() => candidateDigest(root), /symlinks/)
  assert.throws(() => externalTreeDigest(root), /unsupported asset type/)
})

test('API Run freezes an independent model policy and rejects stale preview hashes', t => {
  const fx = fixture(t), id = runId(), run = fx.directory(id)
  const route = { provider: 'fixture', model: 'judge', reasoningEffort: 'off' }
  write(fx.data, 'config/business-model-default.json', JSON.stringify({ schema_version: '1.2', default: route }) + '\n')
  const api = ['init', '--source', source, '--case', caseId, '--executor', 'api', '--review-mode', 'none', '--run-id', id]
  const stale = fx.call([...api, '--expected-inputs-sha256', '0'.repeat(64)])
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /预览后已变化/)
  assert.equal(existsSync(run), false)
  assert.equal(fx.ok(...api), id)
  const frozen = read(join(run, 'inputs.lock.json')), contract = frozen.judge_contract
  assert.deepEqual(contract.model_route, route)
  assert.equal(Object.hasOwn(frozen, 'review_contract'), false)
  const policy = readFileSync(join(run, contract.model_policy_snapshot.path))
  assert.equal(digest(policy), contract.model_policy_snapshot.sha256)
  assert.equal(read(join(run, contract.model_policy_snapshot.path)).default.reasoningEffort, 'off')
})

test('Run 初始化使用本批 H05 冷入口冻结受控构建审读证据', t => {
  const fx = fixture(t)
  const entry = 'dsh/managed/review-fixture.ts', output = 'dsh/managed/review-fixture.mjs'
  const otherEntry = 'dsh/managed/review-other.ts'
  const sourceText = 'export const reviewFixture: string = "固定审读正文"\n'
  write(fx.agent, entry, sourceText)
  write(fx.agent, otherEntry, 'export const otherFixture: number = 42\n')
  const route = { provider: 'fixture', model: 'judge' }
  write(fx.data, 'config/business-model-default.json', JSON.stringify({ schema_version: '1.2', default: route }))
  const engineering = '@harness-engineering-platform/hep-engineering'
  const aliases = Object.fromEntries(['asset-build', 'asset-compiler', 'asset-dependencies'].map(name =>
    [`${engineering}/${name}`, pathToFileURL(join(program, `packages/host/hep-engineering/src/${name}.ts`)).href]))
  aliases['@harness-engineering-platform/hep-assets/source'] = pathToFileURL(join(program, 'packages/host/hep-assets/src/source.ts')).href
  const hook = write(fx.data, '.hep/state/asset-build-test-hook.mjs', `
    import { registerHooks } from 'node:module'
    const aliases = ${JSON.stringify(aliases)}
    registerHooks({ resolve(specifier, context, next) {
      return next(Object.hasOwn(aliases, specifier) ? aliases[specifier] : specifier, context)
    } })
  `)
  const nodeOptions = { NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=' + pathToFileURL(hook).href].filter(Boolean).join(' ') }
  const build = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createAssetBuildHandler } from '${engineering}/asset-build'
    const [root, experiment_id, ...entries] = process.argv.slice(1)
    const handler = createAssetBuildHandler(root, () => { throw new Error('不需要标准依赖') })
    const receipts = []
    for (const entry_path of entries) {
      const request = { experiment_id, entry_path }
      const preview = await handler('preview', request)
      if (!preview.ok) throw new Error(JSON.stringify(preview))
      const built = await handler('build', { ...request, expected_candidate_sha256: preview.value.candidate_sha256,
        expected_preview_sha256: preview.value.preview_sha256 })
      if (!built.ok) throw new Error(JSON.stringify(built))
      receipts.push(built.value)
    }
    console.log(JSON.stringify(receipts))
  `, fx.data, source, entry, otherEntry], { cwd: program, env: { ...fx.environment, ...nodeOptions }, encoding: 'utf8', timeout: 30_000 })
  assert.equal(build.status, 0, build.stderr)
  const receipts = JSON.parse(build.stdout), [receipt] = receipts
  const bridge = spawnSync(process.execPath, ['--experimental-transform-types', join(import.meta.dirname, 'harness-runtime.mts'),
    '--build-evidence', fx.data, source], { cwd: fx.data, env: { ...fx.environment, ...nodeOptions }, encoding: 'utf8', timeout: 30_000 })
  assert.equal(bridge.status, 0, bridge.stderr)
  const initialize = id => fx.call(['init', '--source', source, '--case', caseId, '--executor', 'browser', '--review-mode', 'ai', '--run-id', id], undefined, nodeOptions)
  const id = runId(), accepted = initialize(id)
  assert.equal(accepted.status, 0, accepted.stderr)
  const frozen = read(join(fx.directory(id), 'inputs.lock.json'))
  assert.deepEqual(frozen.harness_review, JSON.parse(bridge.stdout))
  assert.equal(frozen.harness_review.candidate_sha256, frozen.candidate_sha256)
  assert.deepEqual(frozen.harness_review.generated.map(item => [item.path, item.sha256, item.build.build_digest]),
    receipts.map(item => [item.output_path, item.esm_sha256, item.build_digest]))
  const frozenEntry = frozen.harness_review.sources.find(item => item.origin === 'candidate' && item.path === entry)
  assert.equal(frozenEntry?.content, sourceText)
  assert.equal(frozenEntry.sha256, digest(sourceText))
  for (const { path, sha256 } of receipt.platform_sources) {
    assert.ok(frozen.harness_review.sources.some(item =>
      item.origin === 'platform' && item.path === path && item.sha256 === sha256 && digest(item.content) === sha256))
  }

  const reject = pattern => {
    const bad = runId(), rejected = initialize(bad)
    assert.equal(rejected.status, 1, rejected.stderr)
    assert.match(rejected.stderr, pattern)
    assert.equal(existsSync(fx.directory(bad)), false)
  }
  const harness = readFileSync(join(fx.agent, 'harness.yaml'), 'utf8')
  write(fx.agent, 'harness.yaml', harness.replace(`  ${entry}:`, '  dsh/managed/misnamed.ts:'))
  reject(/受控构建审读声明格式无效/)
  write(fx.agent, 'harness.yaml', harness)
  write(fx.agent, output, 'export const stale = true\n')
  reject(/未能核验全部已声明的受控制品/)
})

test('model policy rejects explicit null lists and invalid endpoint syntax', () => {
  const agent = 'zz-test-run', raw = { agent_id: agent }, validate = value => modelPolicy(value, agent, 'analysis-runtime', null)
  assert.throws(() => validate({ ...raw, allowed: null }), /allowed 必须是模型列表/)
  assert.throws(() => validate({ ...raw, credential_refs: null }), /模型凭据引用/)
  assert.throws(() => validate({ ...raw, patch: null }), /模型 Patch 必须是受限配置列表/)
  const patch = [{ id: 'llm-pi-ai', config: { baseURL: 'https:example.invalid' } }]
  assert.throws(() => validate({ ...raw, patch }), /模型端点/)
})

test('direct model lookup accepts platform defaults declared with CRLF and rejects damaged UTF-8', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-run-model-route-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const body = [
    '- id: agent-default-model', '  config:', '    provider: fixture-direct', '    model: fixture-model',
    '- id: llm-pi-ai', '  config:', '    providers:', '      fixture-direct:', '        models:', '          - id: fixture-model',
  ].join('\r\n') + '\r\n'
  const path = write(root, 'agent.patch.yml', body)
  const contract = { managed: root, patch: '/opt/dsh-managed/agent.patch.yml' }
  const policy = { source: 'business-config', default: { provider: 'fixture-direct', model: 'fixture-model' } }
  assert.doesNotThrow(() => assertDirectModelAvailable(contract, policy))
  writeFileSync(path, Buffer.concat([Buffer.from(body), Buffer.from([0xff])]))
  assert.throws(() => assertDirectModelAvailable(contract, policy), /没有可用的直连模型连接/)
})
