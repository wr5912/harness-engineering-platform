import assert from 'node:assert/strict'
import test from 'node:test'
import { nativeJson, nativeQuestionKey, nativeRecordKey, nativeStateKey, questionForm, readJson, renderNative } from '../../src/kev-data/native-input.mts'
import { callKevUpstream, hasKevUpstream } from './upstream-oracle.mts'

test('渲染和请求映射与锁定 KEV 的原生函数一致', { skip: !hasKevUpstream }, () => {
  const states = [null, false, true, 0, 1.5, '人工合成', [null, true, { z: 'first', a: [1, 2] }],
    { z: 'first', nested: { a: 'second', values: [false, 'text'] } }]
  const questions = [
    { type: 'choice', instructions: { task: 'choose' }, criteria: { z: { reason: 'first' }, a: null, empty: '' } },
    { type: 'noul', instructions: ['ready', 'now'], criteria: { false: 'missing', true: { why: 'ready' } } },
    { type: 'noul' },
    { type: 'score', instructions: null, criteria: ['low', { level: 'high' }, 4] },
  ]
  const actual = callKevUpstream(`
result = []
for state in request["states"]:
    forms = []
    for question in request["questions"]:
        model_request = api.SystemOneRequest.model_validate({"state": state, "questions": {"q": question}})
        record, metadata = api.to_record(model_request)
        forms.append({"state": record["state"], "instructions": record["questions"][0]["instr"],
                      "options": record["questions"][0]["options"], "keys": metadata[0]["keys"]})
    result.append({"rendered": api.render(state), "forms": forms})
`, { states, questions })
  assert.deepEqual(actual, states.map(state => {
    const rendered = renderNative(state)
    return { rendered, forms: questions.map(question => {
      const form = questionForm(question, false)
      return { state: rendered, instructions: form.instructions, options: form.options.map(pair => pair[1]), keys: form.options.map(pair => pair[0]) }
    }) }
  }))
})

test('原生 KEV 输入保留回执字段顺序和 JSON 数值对渲染的影响', () => {
  const raw = '{"10":1.0,"2":-0.0,"nested":[1e-06,1e16,true,null],"朱":"样本"}'
  const state = readJson(raw)
  assert.equal(nativeStateKey(state), '031f66fb0facc5ba1cf36b1285cc2dfd55bb03d9769ac04bfd4d399704d93618')
  assert.equal(nativeJson(state), raw.replace('1e16', '1e+16'))
  assert.notEqual(nativeStateKey(readJson('{"10":1,"2":0}')), nativeStateKey(readJson('{"10":1.0,"2":-0.0}')))
  assert.notEqual(nativeStateKey(readJson('{"10":1,"2":0}')), nativeStateKey(readJson('{"2":0,"10":1}')))
})

test('资格回执 JSON 拒绝重复键和无法无损核对的数值', () => {
  assert.throws(() => readJson('{"details":{"value":0,"value":1}}'), { code: 'duplicate_json_key' })
  assert.throws(() => readJson('{"invalid":NaN}'), { code: 'nonfinite_number' })
  assert.throws(() => readJson('{"invalid":1e999}'), { code: 'nonfinite_number' })
  assert.throws(() => readJson('{"unsafe":9007199254740992}'), { code: 'unsupported_number_precision' })
})

test('选择题顺序无法制造独立样本且 score 顺序保留真实含义', () => {
  const state = readJson('{"messages":[{"role":"user","content":"固定输入"}]}')
  const sameChoice = (values: Array<[string, string]>) => ({ type: 'choice', instructions: '选择入口', criteria: Object.fromEntries(values) })
  const sameScore = (criteria: string[]) => ({ type: 'score', instructions: '选择等级', criteria })
  const a: Array<[string, string]> = [['first', '第一'], ['second', '第二']]
  assert.equal(nativeQuestionKey(state, sameChoice(a)), nativeQuestionKey(state, sameChoice([...a].reverse())))
  assert.notEqual(nativeQuestionKey(state, sameScore(['高', '低'])), nativeQuestionKey(state, sameScore(['低', '高'])))
})

test('对象和等价文本渲染为同一输入，评分选项顺序参与题目身份', () => {
  const structuredState = { request: 'same' }
  const renderedState = 'request: same'
  const structuredQuestion = { type: 'choice', instructions: { task: 'choose' }, criteria: { read: { reason: 'known file' }, search: 'unknown path' } }
  const renderedQuestion = { type: 'choice', instructions: 'task: choose', criteria: { search: 'unknown path', read: 'reason: known file' } }
  const score = { type: 'score', instructions: 'Severity', criteria: ['low', 'high'] }
  assert.equal(nativeStateKey(structuredState), nativeStateKey(renderedState))
  assert.equal(nativeQuestionKey(structuredState, structuredQuestion), nativeQuestionKey(renderedState, renderedQuestion))
  assert.notEqual(nativeQuestionKey('same', score), nativeQuestionKey('same', { ...score, criteria: ['high', 'low'] }))
})

test('原始字段和选项顺序影响记录摘要，选择选项顺序与题目身份无关', () => {
  const state = { z: 'first', a: 'second' }
  const route = { type: 'choice', instructions: 'Choose', criteria: { z: 'first', a: 'second' }, label: 'z' }
  const record = { state, questions: { route } }
  const reorderedState = { ...record, state: { a: 'second', z: 'first' } }
  const reorderedChoices = { ...route, criteria: { a: 'second', z: 'first' } }
  assert.notEqual(nativeRecordKey(record), nativeRecordKey(reorderedState))
  assert.notEqual(nativeRecordKey(record), nativeRecordKey({ state, questions: { route: reorderedChoices } }))
  assert.equal(nativeQuestionKey(state, route), nativeQuestionKey(state, reorderedChoices))
})

test('既有原生数据的数值状态和题干保留浮点字面量', () => {
  const first = readJson('{"state":1.0,"questions":{"q":{"type":"noul","instructions":2.0}}}')
  const other = readJson('{"state":1,"questions":{"q":{"type":"noul","instructions":2}}}')
  assert.notEqual(nativeRecordKey(first), nativeRecordKey(other))
  assert.notEqual(nativeQuestionKey(first.state, first.questions.q, first), nativeQuestionKey(other.state, other.questions.q, other))
})
