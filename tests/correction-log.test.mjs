import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { temporaryDirectory } from './support/testkit.mts'

const script = fileURLToPath(new URL('../.agents/skills/ai-correction-log/scripts/record-correction.mts', import.meta.url))
const logDirectory = 'docs/AI纠错记录'

function validRecord(overrides = {}) {
  return {
    时间: '2026-09-17 10:30',
    原提问要点: '新增输入时同步更新对应场景预置文档',
    AI错误要点: '补充预置落到独立文件，未并入 flt.md；ins.md 未登记映射',
    我的纠正要点: '补充输入必须同时更新对应场景预置文件并登记映射',
    AI反思: '把生成物归属当成绕开理由，未先修生成逻辑',
    根因: '未先解决脚本覆盖风险就选择绕行，并把无需新分支误当成无需登记',
    改进方法: '新增内容先判定目标文件是否由脚本生成，若是先改生成逻辑再写内容',
    标签: ['遗漏约束', '资产结构'],
    ...overrides,
  }
}

function root(t) { return temporaryDirectory(t, 'zz-test-correction-log-') }
function dayFile(repo, day = '2026-09-17') { return join(repo, logDirectory, `${day}.jsonl`) }
function dayLines(repo) { return readFileSync(dayFile(repo), 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line)) }
function invoke(args, options = {}, entry = script) {
  const result = spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', timeout: 20_000, ...options })
  assert.ifError(result.error)
  return result
}
function recordArgs(repo, payload) { return ['--repo', repo, '--json', JSON.stringify(payload)] }
function run(repo, payload) { return invoke(recordArgs(repo, payload)) }
function success(result, state = 'appended') {
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).status, state)
}

test('按天创建 JSONL 并保留字段顺序、标签和回执', t => {
  const repo = root(t), payload = validRecord(), result = run(repo, payload)
  success(result)
  assert.deepEqual(JSON.parse(result.stdout), { status: 'appended', path: dayFile(repo), 时间: payload.时间 })
  const [row] = dayLines(repo)
  assert.deepEqual(Object.keys(row), Object.keys(payload))
  assert.deepEqual(row, payload)
  assert.equal(dayLines(repo).length, 1)
})

test('接受标准输入和 JSON 文件，时间覆盖决定写入日期', t => {
  const repo = root(t), input = JSON.stringify(validRecord()), source = join(repo, 'correction.json')
  success(invoke(['--repo', repo, '--file', '-', '--time', '2026-09-18 09:05'], { input }))
  assert.ok(existsSync(dayFile(repo, '2026-09-18')))
  writeFileSync(source, input)
  success(invoke(['--repo', repo, '--file', source]))
  const conflict = invoke(['--repo', repo, '--file', source, '--json', input])
  assert.equal(conflict.status, 2)
  assert.match(conflict.stderr, /--json 与 --file 只能选一个/)
})

test('省略时间时使用本地当前日期与时分', t => {
  const repo = root(t), record = validRecord()
  delete record.时间
  const result = run(repo, record)
  success(result)
  const receipt = JSON.parse(result.stdout), now = new Date()
  const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
  assert.match(receipt.时间, /^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}$/)
  assert.equal(receipt.path, dayFile(repo, today))
  assert.equal(JSON.parse(readFileSync(receipt.path, 'utf8')).时间, receipt.时间)
})

test('同日相同纠正跳过，另一条仅追加到已有字节之后', t => {
  const repo = root(t)
  success(run(repo, validRecord()))
  const prior = readFileSync(dayFile(repo), 'utf8')
  success(run(repo, validRecord({ 时间: '2026-09-17 11:00' })), 'skipped-duplicate')
  assert.equal(readFileSync(dayFile(repo), 'utf8'), prior)
  success(run(repo, validRecord({ AI错误要点: '另一处错误点', 我的纠正要点: '另一条修正要求' })))
  assert.ok(readFileSync(dayFile(repo), 'utf8').startsWith(prior))
  assert.equal(dayLines(repo).length, 2)
})

test('保留未带换行的既有有效 JSON，并在新行追加', t => {
  const repo = root(t), file = dayFile(repo), prior = JSON.stringify(validRecord())
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, prior)
  success(run(repo, validRecord({ AI错误要点: '补充另一条历史记录' })))
  assert.equal(dayLines(repo).length, 2)
  assert.ok(readFileSync(file, 'utf8').startsWith(`${prior}\n`))
})

test('拒绝缺少字段、额外字段、超长、占位值、多行或错误时间', t => {
  const repo = root(t), missing = validRecord()
  delete missing.根因
  const cases = [
    [missing, /缺少必填字段/],
    [validRecord({ 备注: '多余' }), /字段不膨胀/],
    [validRecord({ AI错误要点: '错'.repeat(201) }), /超过 200 字上限/],
    [validRecord({ 根因: 'N/A' }), /不能为空或占位值/],
    [validRecord({ AI反思: '第一行\n第二行' }), /压成一行/],
    [validRecord({ 时间: '2026/09/17 10:30' }), /YYYY-MM-DD HH:MM/],
  ]
  for (const [payload, reason] of cases) {
    const result = run(repo, payload)
    assert.equal(result.status, 2)
    assert.match(result.stderr, reason)
  }
  assert.ok(!existsSync(join(repo, logDirectory)))
})

test('标签可省略，重复标签折叠，最多五个', t => {
  const repo = root(t), record = validRecord()
  delete record.标签
  success(run(repo, record))
  assert.ok(!Object.hasOwn(dayLines(repo)[0], '标签'))
  const tooMany = run(repo, validRecord({ 标签: Array.from({ length: 6 }, (_, index) => `t${index}`) }))
  assert.equal(tooMany.status, 2)
  assert.match(tooMany.stderr, /标签最多 5 个/)
  success(run(repo, validRecord({ AI错误要点: '第二条', 标签: [' 重复 ', '重复', '另一项'] })))
  assert.deepEqual(dayLines(repo)[1].标签, ['重复', '另一项'])
})

for (const [field, value, fragment] of [
  ['AI错误要点', '把 api_key: abcdef1234567890 写进了回复', 'abcdef1234567890'],
  ['我的纠正要点', 'Authorization: Bearer abcdefghijklmnop1234', 'abcdefghijklmnop1234'],
  ['改进方法', '不要回显 https://user:passw0rd@example.com/path', 'passw0rd'],
  ['标签', ['sk-1234567890abcdef'], '1234567890abcdef'],
]) {
  test(`拒绝 ${field} 中的疑似凭据并且原值不进入诊断`, t => {
    const repo = root(t), result = run(repo, validRecord({ [field]: value }))
    assert.equal(result.status, 3, result.stdout)
    assert.match(result.stderr, /疑似敏感信息/)
    assert.ok(!result.stderr.includes(fragment))
    assert.ok(!existsSync(join(repo, logDirectory)))
  })
}

test('当天损坏文件的原字节完全保留，合法重复也不掩盖后续坏行', t => {
  const repo = root(t), file = dayFile(repo), data = `${JSON.stringify(validRecord())}\n{not json}\n`
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, data)
  const result = run(repo, validRecord())
  assert.equal(result.status, 4)
  assert.match(result.stderr, /第 2 行不是合法 JSON/)
  assert.equal(readFileSync(file, 'utf8'), data)
})

test('拒绝日文件被目录或链接占用', t => {
  const blocked = root(t)
  mkdirSync(dayFile(blocked), { recursive: true })
  const directory = run(blocked, validRecord())
  assert.equal(directory.status, 4)
  assert.match(directory.stderr, /记录路径被目录或链接占用/)
  const repo = root(t), file = dayFile(repo), target = join(repo, 'outside.jsonl')
  mkdirSync(dirname(file), { recursive: true })
  symlinkSync(target, file)
  const linked = run(repo, validRecord())
  assert.equal(linked.status, 4)
  assert.match(linked.stderr, /记录路径被目录或链接占用/)
  assert.ok(!existsSync(target))
})

test('从复制后的脚本真实位置推断项目根，独立于 cwd', t => {
  const temp = root(t), repo = join(temp, 'repo'), copied = join(repo, '.agents/skills/ai-correction-log/scripts/record-correction.mts')
  mkdirSync(dirname(copied), { recursive: true })
  copyFileSync(script, copied)
  success(invoke(['--json', JSON.stringify(validRecord())], { cwd: temp }, copied))
  assert.ok(existsSync(dayFile(repo)))
  assert.ok(!existsSync(dayFile(temp)))
})

test('并发写入只追加一次，所有其他进程返回重复回执', async t => {
  const repo = root(t)
  const results = await Promise.all(Array.from({ length: 10 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...recordArgs(repo, validRecord())], {
      stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.timeout(15_000),
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', bytes => { stdout += bytes })
    child.stderr.on('data', bytes => { stderr += bytes })
    child.on('error', reject)
    child.on('close', status => resolve({ status, stdout, stderr }))
  })))
  for (const result of results) assert.equal(result.status, 0, result.stderr)
  const statuses = results.map(result => JSON.parse(result.stdout).status)
  assert.equal(statuses.filter(status => status === 'appended').length, 1)
  assert.equal(statuses.filter(status => status === 'skipped-duplicate').length, 9)
  assert.equal(dayLines(repo).length, 1)
})
