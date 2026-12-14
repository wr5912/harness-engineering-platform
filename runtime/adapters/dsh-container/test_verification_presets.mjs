import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyEvaluationPresets } from './verification-presets.mts'

const target = 'selected-business-preset'
const required = [target, 'evaluation-judge', 'scenario-analysis']
const envDefault = { __jsExpr: 'process.env.DSH_EVAL_TARGET_PRESET' }
const registry = defaultPreset => ({
  id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: defaultPreset },
})
const declaration = id => ({ id: `preset-${id}`, name: '@deepseek-ai/dsh-agent-preset', config: { id } })
const compose = defaultPreset => [registry(defaultPreset), ...[...required, 'cordis'].map(declaration)]

test('evaluation preset declarations allow the built-in cordis with the selected default', () => {
  const expected = { default: target, required }
  assert.deepEqual(verifyEvaluationPresets(compose(target), target, 'different'), expected)
  assert.deepEqual(verifyEvaluationPresets(compose(envDefault), target, target), expected)
  assert.deepEqual(verifyEvaluationPresets(compose('cordis'), 'cordis'), {
    default: 'cordis', required: ['cordis', 'evaluation-judge', 'scenario-analysis'],
  })
})

test('evaluation preset registry rejects enabling implicit shipped and user roots', () => {
  for (const option of ['includeShippedRoot', 'includeUserRoot']) {
    const entries = compose(target)
    entries[0].config[option] = true
    assert.throws(() => verifyEvaluationPresets(entries, target), /selected preset roots/)
  }
})

test('evaluation preset default must match the selected source without executing JS', () => {
  for (const [defaultPreset, injectedTarget] of [
    ['cordis', target], [undefined, target], [envDefault, 'different'], [envDefault, undefined],
    [{ __jsExpr: 'process.env.DSH_EVAL_TARGET_PRESET || "cordis"' }, target],
  ]) {
    assert.throws(() => verifyEvaluationPresets(compose(defaultPreset), target, injectedTarget), /registry default/)
  }
  const entries = compose(target)
  entries[0].config.selectedDefault = 'cordis'
  assert.throws(() => verifyEvaluationPresets(entries, target, target), /registry default/)
})

test('evaluation composition requires one enabled native registry', () => {
  const [row, ...presets] = compose(target)
  for (const entries of [
    {}, presets, [{ ...row, disabled: true }, ...presets], [{ ...row, name: 'other' }, ...presets],
    [row, { ...row, id: 'second-registry' }, ...presets],
  ]) {
    assert.throws(() => verifyEvaluationPresets(entries, target, target), /registry declaration|entry list/)
  }
})

test('the selected source preset must be distinct from the evaluation roles', () => {
  const entries = compose('evaluation-judge')
  assert.throws(() => verifyEvaluationPresets(entries, 'evaluation-judge', undefined), /distinct subject preset/)
})

for (const id of required) {
  test(`evaluation composition requires one enabled native ${id} declaration`, () => {
    const entries = compose(target).filter(row => row.config.id !== id)
    const row = declaration(id)
    for (const extra of [
      [], [{ ...row, disabled: true }], [{ ...row, name: 'other' }], [{ ...row, config: { id: 'wrong' } }],
      [row, { ...row, id: 'second-preset-row' }],
    ]) {
      assert.throws(() => verifyEvaluationPresets([...entries, ...extra], target, target), new RegExp(`declaration.*${id}`))
    }
  })
}
