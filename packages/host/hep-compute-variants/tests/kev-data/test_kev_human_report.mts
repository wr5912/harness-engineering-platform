import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { performReport } from '../../contracts/human-report.ts'

function directory(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'zz-test-kev-human-report-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('人读报告按原样输出空工件、重复原因和带围栏的诊断', t => {
  const root = directory(t)
  writeFileSync(join(root, 'fixture.json'), '')
  const result = performReport({ action: 'emit', out: root, stage: 'prepare-training', status: 'blocked', summary: ['固定说明', ''],
    reason_codes: ['invalid_input', 'invalid_input'], next_step: '请复核。', artifacts: [['结果', 'fixture.json'], ['缺失', 'unknown.json']],
    diagnostics: ['保留诊断 ```'], json_output: true, machine_json: '{"status": "blocked", "preview": 1.0}' })
  assert.deepEqual(result, { value: join(root, 'report.md'), stdout: '{"status": "blocked", "preview": 1.0}\n' })
  assert.equal(readFileSync(join(root, 'report.md'), 'utf8'), [
    '# 训练准备', '', '**当前不能继续**', '', '固定说明', '', '## 需要处理的事项', '',
    '- 输入内容或结构不符合要求，请按诊断位置修正。（`invalid_input`）', '', '## 接下来', '', '请复核。', '',
    '## 文件', '', '- 结果：`fixture.json`', '', '## 排查明细', '', '以下保留原始诊断，便于定位字段、行号或文件错误。', '',
    '````text', '保留诊断 ```', '````', '',
  ].join('\n'))
  assert.equal(readFileSync(join(root, 'fixture.json'), 'utf8'), '')
})

test('原因查询与短回执只读，保留未知状态与原始诊断', t => {
  const root = directory(t)
  const reason = performReport({ action: 'reasons', codes: ['unknown-fixture'] })
  assert.deepEqual(reason.value, ['该检查项尚未通过或需要复核；请按原始错误码核对机器报告中的具体诊断。'])
  const result = performReport({ action: 'summary', stage: 'fixture', status: 'pending-fixture', summary: '固定说明',
    report_path: join(root, 'none.md'), diagnostics: ['固定诊断'] })
  assert.equal(result.stdout, 'fixture：状态待确认（pending-fixture）。\n固定说明\n原始诊断：固定诊断\n')
  assert.deepEqual(readdirSync(root), [])
})

test('写入错误不产生短回执，报告可在机器输出失败之前落盘', t => {
  const root = directory(t), nested = join(root, 'sidecar')
  assert.throws(() => performReport({ action: 'report', out: nested, stage: 'encoding', status: 'blocked', summary: '固定说明' }), { code: 'ENOENT' })
  assert.deepEqual(readdirSync(root), [])
  mkdirSync(nested)
  assert.throws(() => performReport({ action: 'emit', out: nested, stage: 'encoding', status: 'blocked', summary: '固定说明',
    json_output: true, machine_error: { type: 'ValueError', message: 'Out of range float values are not JSON compliant' } }), /Out of range float/)
  assert.deepEqual(readdirSync(nested), ['report.md'])
})

test('介质中的独立工具按 stdin 协议返回回执和同名报告', t => {
  const root = directory(t), packaged = join(root, 'program/packages/host/hep-compute-variants/contracts')
  mkdirSync(packaged, { recursive: true })
  writeFileSync(join(packaged, '../package.json'), '{"type":"module"}')
  const entry = join(packaged, 'human-report.ts')
  copyFileSync(new URL('../../contracts/human-report.ts', import.meta.url), entry)
  const result = spawnSync(process.execPath, [entry], { cwd: root, encoding: 'utf8', input: JSON.stringify({
    action: 'emit', out: root, stage: 'check-encoding', status: 'blocked', summary: '固定说明',
    reason_codes: ['report_write_failed'], json_output: true, report_name: 'encoding.md',
  }) })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.deepEqual(JSON.parse(result.stdout), { value: join(root, 'encoding.md'),
    stdout: '{"stage": "check-encoding", "status": "blocked", "reason_codes": ["report_write_failed"]}\n' })
  assert.match(readFileSync(join(root, 'encoding.md'), 'utf8'), /^# 编码检查\n/)
})
