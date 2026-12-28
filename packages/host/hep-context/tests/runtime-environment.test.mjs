import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runtimeEnvironment } from '@harness-engineering-platform/hep-context/runtime-environment'

const runner = fileURLToPath(import.meta.resolve('@harness-engineering-platform/hep-context/runtime-environment'))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-runtime-env-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const managerRoot = join(root, 'manager-workspace')
  const request = { programRoot: join(root, '程序'), dataRoot: join(managerRoot, '数据'), python: join(root, 'fixture-python'),
    home: join(root, '管理 HOME'), managerRoot, businessRoot: join(managerRoot, 'business-agents'), applied: false }
  const path = join(request.dataRoot, '.hep/state/credentials/models.llm-api-key')
  mkdirSync(dirname(path), { recursive: true })
  return { request, path, root }
}

test('启动环境保留现有凭据优先级与空值，不修改继承环境和凭据文件', t => {
  const { request, path } = fixture(t)
  const inherited = { DEEPSEEK_API_KEY: '', UNKNOWN_INHERITED: 'kept', HARNESS_PYTHON: '/old' }
  assert.deepEqual(runtimeEnvironment(request, inherited), {
    ...inherited, DSH_HOME: request.home, HARNESS_ASSET_ROOT: request.dataRoot, HARNESS_PROGRAM_ROOT: request.programRoot,
    HARNESS_BUSINESS_AGENTS_ROOT: request.businessRoot, HARNESS_MANAGER_WORKSPACE_ROOT: request.managerRoot,
    HARNESS_PYTHON: request.python, HARNESS_SITES_CONFIG: join(request.dataRoot, 'config/sites.json'),
  })
  const secret = JSON.stringify({ DEEPSEEK_API_KEY: 125, LOCAL_LLM_API_KEY: ' fixture-local ',
    LOCAL_LLM_BASE_URL: 'http://127.0.0.1:8000', XIAOMI_TOKEN_PLAN_CN_API_KEY: 'fixture-xiaomi', UNKNOWN_FILE_FIELD: 'ignored' })
  writeFileSync(path, secret)
  const env = runtimeEnvironment(request, inherited)
  assert.equal(env.DEEPSEEK_API_KEY, '')
  assert.equal(env.LOCAL_LLM_API_KEY, ' fixture-local ')
  assert.equal(env.LOCAL_LLM_BASE_URL, 'http://127.0.0.1:8000')
  assert.equal(env.XIAOMI_TOKEN_PLAN_CN_API_KEY, 'fixture-xiaomi')
  assert.equal(env.UNKNOWN_FILE_FIELD, undefined)
  assert.deepEqual(inherited, { DEEPSEEK_API_KEY: '', UNKNOWN_INHERITED: 'kept', HARNESS_PYTHON: '/old' })
  assert.equal(readFileSync(path, 'utf8'), secret)
})

test('原生启动使用当前扩展快照，独立维护命令保留原环境边界', t => {
  const { request } = fixture(t)
  const inherited = { DSH_AGENTS_HOME: '', HARNESS_DATA_EXTENSION_GENERATION: 'outdated',
    HARNESS_MANAGER_EXTENSIONS: 'inherited', HARNESS_DSH_ENTRY: '/old/bin' }
  const outputs = [{ id: 'fixture', output: join(request.dataRoot, '.hep/state/build-cache/示例') }]
  const extension = { id: 'fixture', name: join(outputs[0].output, 'plugin.js'), disabled: false }
  const current = runtimeEnvironment({ ...request, native: { outputs, dshEntry: '/native/bin' } }, inherited)
  assert.deepEqual(JSON.parse(current.HARNESS_MANAGER_EXTENSIONS), [extension])
  assert.equal(current.HARNESS_DATA_EXTENSION_GENERATION, undefined)
  assert.equal(current.DSH_AGENTS_HOME, '')
  assert.equal(current.HARNESS_DSH_ENTRY, '/native/bin')
  const applied = runtimeEnvironment({ ...request, applied: true, native: { dshEntry: '/native/bin',
    binding: { extensions: [extension], dataExtensionGeneration: 'frozen-release' } } },
  { HARNESS_DATA_EXTENSION_GENERATION: 'outdated' })
  assert.equal(applied.HARNESS_SITES_CONFIG, join(request.programRoot, '.hep/state/applied-platform.json'))
  assert.equal(applied.HARNESS_DATA_EXTENSION_GENERATION, 'frozen-release')
  assert.equal(applied.DSH_AGENTS_HOME, join(request.home, '.hep/state/shared-agents'))
  assert.deepEqual(JSON.parse(applied.HARNESS_MANAGER_EXTENSIONS), [extension])
  const plain = runtimeEnvironment(request, inherited)
  for (const key of Object.keys(inherited)) assert.equal(plain[key], inherited[key])
})

test('环境工具执行真实子入口并保留状态码，凭据仅进入子进程环境', t => {
  const { request, path } = fixture(t)
  const dummy = 'fixture-runtime-proof'
  writeFileSync(path, JSON.stringify({ DEEPSEEK_API_KEY: dummy }))
  const payload = JSON.stringify(request)
  assert.equal(payload.includes(dummy), false)
  const result = spawnSync(process.execPath, [runner, payload, 'node', '-e',
    "if (!process.env.DEEPSEEK_API_KEY || process.argv.join(' ').includes(process.env.DEEPSEEK_API_KEY) || 'PWD' in process.env) process.exit(11); process.exit(17)"],
  { encoding: 'utf8', env: { PATH: dirname(process.execPath) } })
  assert.equal(result.status, 17, result.stderr)
  assert.equal(result.stdout, '')
  assert.doesNotMatch(result.stderr, new RegExp(dummy))
  const unavailable = spawnSync(process.execPath, [runner, payload, join(request.home, 'absent')], { env: {}, encoding: 'utf8' })
  assert.equal(unavailable.status, 126)
  assert.match(unavailable.stderr, /无法执行平台运行命令/)
  assert.doesNotMatch(unavailable.stderr, new RegExp(dummy))
})

test('执行委托保留路径参数字节、PWD 和解释器失配诊断', t => {
  const { request, root } = fixture(t)
  const payload = JSON.stringify(request)
  const script = join(root, '启动 输入'), argument = '保留 $HOME ; \"$(fixture)\"'
  symlinkSync(process.execPath, script)
  const args = ['-e', 'console.log(process.env.PWD + "\\n" + process.argv[1])', argument]
  const success = spawnSync(process.execPath, [runner, payload, script, ...args], { env: { PWD: '/fixture/previous cwd' }, encoding: 'utf8' })
  assert.equal(success.status, 0, success.stderr)
  assert.equal(success.stdout, '/fixture/previous cwd\n' + argument + '\n')
  const broken = join(root, '解释器缺失')
  writeFileSync(broken, '#!/hep-runtime-fixture/missing-interpreter\nexit 0\n')
  chmodSync(broken, 0o700)
  const unavailable = spawnSync(process.execPath, [runner, payload, broken], { env: {}, encoding: 'utf8' })
  assert.equal(unavailable.signal, null)
  assert.equal(unavailable.status, 127)
  assert.equal(unavailable.stdout, '')
  assert.match(unavailable.stderr, /解释器缺失/)
})

test('凭据内容无效时返回稳定诊断而不打印内容', t => {
  const { request, path } = fixture(t)
  for (const [source, diagnostic] of [
    ['{"DEEPSEEK_API_KEY":"fixture-private"', '无法读取本地模型凭据 JSON 文件。'],
    ['["fixture-private"]', '本地模型凭据必须是 JSON 字段映射。'],
    ['{"DEEPSEEK_API_KEY":123}', '本地模型凭据字段 DEEPSEEK_API_KEY 必须是非空字符串。'],
    ['{"DEEPSEEK_API_KEY":"\u0085"}', '本地模型凭据字段 DEEPSEEK_API_KEY 必须是非空字符串。'],
    ['{"DEEPSEEK_API_KEY":"fixture-private\\u0000"}', '本地模型凭据字段 DEEPSEEK_API_KEY 必须是非空字符串。'],
  ]) {
    writeFileSync(path, source)
    const result = spawnSync(process.execPath, [runner, JSON.stringify(request), process.execPath, '-e', 'process.exit(11)'],
      { env: {}, encoding: 'utf8' })
    assert.equal(result.status, 78)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr.trim(), diagnostic)
  }
})
