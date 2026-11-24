import test from 'node:test'
import assert from 'node:assert/strict'
import { validateCheckProposal } from './diagnostic-context.ts'

const fixtureSchema = { type: 'object', required: ['assetId'], additionalProperties: false, properties: {
  assetId: { type: 'integer', minimum: 1 },
  options: { type: 'object', required: ['limit', 'mode'], additionalProperties: false, properties: {
    limit: { type: 'integer', minimum: 1, maximum: 100 }, mode: { type: 'string', enum: ['current', 'history'] },
    filters: { type: 'object', additionalProperties: false, properties: { healthy: { type: 'boolean' }, label: { type: 'string' } } }
  } }
} }
function fixtureValidate(schema, value) {
  if (schema === false) return false
  if (schema === true) return true
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    if ((schema.required ?? []).some(key => !Object.hasOwn(value, key))) return false
    if (schema.additionalProperties === false && Object.keys(value).some(key => !Object.hasOwn(schema.properties ?? {}, key))) return false
    if (!Object.entries(schema.properties ?? {}).every(([key, child]) => !Object.hasOwn(value, key) || fixtureValidate(child, value[key]))) return false
  } else if (schema.type === 'integer' ? !Number.isInteger(value) : schema.type && typeof value !== schema.type) return false
  if (schema.enum && !schema.enum.includes(value)) return false
  if (typeof value === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) return false
  return true
}
const proposal = { id: 'p1', operation: 'read-power', object_id: 'asset:1', purpose: '区分当前电源状态', discriminates: ['power-off'], prerequisites: ['identity'], args: { assetId: 1 } }
const capability = { inputSchema: fixtureSchema, readonly: true, permission: 'granted', binding: { object_id: 'asset:1', args: { assetId: 1 } }, scope: { object_ids: ['asset:1'] } }
const state = { allowed: ['read-power'], objects: ['asset:1'], evidenceIds: ['identity'], used: [], remaining: 1, permitted: true, capabilities: { 'read-power': capability }, validateSchema: fixtureValidate }
test('受控提议范围、前置、预算和授权校验', () => {
  assert.ok(validateCheckProposal(proposal, state).fingerprint)
  assert.throws(() => validateCheckProposal(proposal, { ...state, remaining: 0 }))
  assert.throws(() => validateCheckProposal(proposal, { ...state, permitted: false }))
  assert.throws(() => validateCheckProposal(proposal, { ...state, evidenceIds: [] }))
  assert.throws(() => validateCheckProposal(proposal, { ...state, objects: [] }))
})
test('已有尝试（包括未知执行）不自动重发', () => {
  const first = validateCheckProposal(proposal, state)
  assert.throws(() => validateCheckProposal(proposal, { ...state, used: [first.fingerprint] }), /先查原请求/)
  assert.throws(() => validateCheckProposal(proposal, { ...state, attempts: [{ fingerprint: first.fingerprint, status: 'unknown', request_id: 'request-17' }] }), /先查原请求 request-17/)
})
test('递归canonical使嵌套参数等价请求去重；观测目的纳入key，数组保留顺序', () => {
  const first = { ...proposal, args: { assetId: 1, options: { limit: 10, mode: 'current', filters: { label: 'edge', healthy: true } } } }
  const reordered = { ...proposal, args: { options: { filters: { healthy: true, label: 'edge' }, mode: 'current', limit: 10 }, assetId: 1 } }
  const checked = validateCheckProposal(first, state)
  assert.equal(validateCheckProposal(reordered, state).fingerprint, checked.fingerprint)
  assert.throws(() => validateCheckProposal(reordered, { ...state, used: [checked.fingerprint] }), /先查原请求/)
  assert.notEqual(validateCheckProposal({ ...reordered, purpose: '区分历史电源状态' }, state).fingerprint, checked.fingerprint)
  const arrays = { ...state, capabilities: { 'read-power': { ...capability, inputSchema: true } } }
  assert.notEqual(validateCheckProposal({ ...proposal, args: { assetId: 1, sequence: [1, 2] } }, arrays).fingerprint, validateCheckProposal({ ...proposal, args: { assetId: 1, sequence: [2, 1] } }, arrays).fingerprint)
})
test('未知schema、缺validator和未知能力拒绝；仅真实传入schema交给校验器', () => {
  for (const missing of [{ capabilities: undefined }, { capabilities: {} }, { validateSchema: undefined }, { capabilities: { 'read-power': { ...capability, inputSchema: undefined } } }]) {
    assert.throws(() => validateCheckProposal(proposal, { ...state, ...missing }), /真实schema/)
  }
  let calls = 0
  validateCheckProposal(proposal, { ...state, validateSchema(schema, args) { calls++; assert.equal(schema, fixtureSchema); assert.equal(args, proposal.args); return fixtureValidate(schema, args) } })
  assert.equal(calls, 1)
  assert.throws(() => validateCheckProposal(proposal, { ...state, validateSchema: () => Promise.resolve(true) }), /schema约束/)
})
test('真实schema约束包含required、嵌套类型、enum、范围和额外字段', () => {
  for (const args of [{}, { assetId: '1' }, { assetId: 1, unexpected: true },
    { assetId: 1, options: { limit: 1 } }, { assetId: 1, options: { limit: 1.5, mode: 'current' } },
    { assetId: 1, options: { limit: 101, mode: 'current' } }, { assetId: 1, options: { limit: 1, mode: 'delete' } },
    { assetId: 1, options: { limit: 1, mode: 'current', filters: { healthy: 'true' } } }]) {
    assert.throws(() => validateCheckProposal({ ...proposal, args }, state))
  }
  assert.ok(validateCheckProposal({ ...proposal, args: { assetId: 1, options: { limit: 100, mode: 'history' } } }, state))
})
test('只读、绑定、权限与scope均须核实，合法schema不能绕过参数授权范围', () => {
  for (const metadata of [{ readonly: false }, { permission: 'unknown' }, { permission: 'denied' },
    { binding: { object_id: 'asset:2', args: { assetId: 1 } } }, { scope: { object_ids: [] } }]) {
    assert.throws(() => validateCheckProposal(proposal, { ...state, capabilities: { 'read-power': { ...capability, ...metadata } } }))
  }
  assert.throws(() => validateCheckProposal({ ...proposal, args: { assetId: 2 } }, state), /绑定/)
  const scoped = { ...state, capabilities: { 'read-power': { ...capability, scope: { object_ids: ['asset:1'], inputSchema: { type: 'object', properties: { options: { type: 'object', properties: { limit: { type: 'integer', maximum: 5 } } } } } } } } }
  assert.throws(() => validateCheckProposal({ ...proposal, args: { assetId: 1, options: { limit: 6, mode: 'current' } } }, scoped), /scope约束/)
  assert.ok(validateCheckProposal({ ...proposal, args: { assetId: 1, options: { limit: 5, mode: 'current' } } }, scoped))
})
test('非法JSON参数和循环值拒绝，不可在canonical时悄悄删去', () => {
  const jsonState = { ...state, capabilities: { 'read-power': { ...capability, inputSchema: true } } }
  const circular = {}; circular.self = circular
  for (const value of [undefined, NaN, Infinity, new Date(), circular, [undefined], 1n, () => true]) {
    assert.throws(() => validateCheckProposal({ ...proposal, args: { assetId: 1, value } }, jsonState), /JSON/)
  }
})
