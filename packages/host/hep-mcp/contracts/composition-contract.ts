import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { ValidateFunction } from 'ajv/dist/2020.js'
import { canonical } from './json-canonical.ts'

export type CompositionContract = {
  schemaVersion: 1
  inputSchema: Record<string, any>
  outputSchema: Record<string, any>
  responseMode: 'complete' | 'accepted'
}

export type CompositionReadLeaf = {
  serverId: string
  operationId: string
  method: 'GET'
  target: string
  queryParameters: string[]
  contractDigest: string
}

export type CompositionReadProof = {
  schemaVersion: 1
  versionId: string
  implementationDigest: string
  leaves: CompositionReadLeaf[]
}

export function compositionReadProofDigest(proof: CompositionReadProof): string {
  return createHash('sha256').update(canonical(proof)).digest('hex')
}

export const compositionContractDigest = (contract: CompositionContract) => createHash('sha256').update(canonical(contract)).digest('hex')

const validators = new Map<string, { input: ValidateFunction; output: ValidateFunction }>()
const require = createRequire(import.meta.url)

function compile(contract: CompositionContract) {
  const digest = compositionContractDigest(contract)
  const cached = validators.get(digest)
  if (cached) return cached
  const { Ajv2020 } = require('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js')
  const options = { allErrors: true, strict: false, addUsedSchema: false }
  const result = {
    input: new Ajv2020({ ...options, useDefaults: true }).compile(contract.inputSchema),
    output: new Ajv2020(options).compile(contract.outputSchema),
  }
  if (validators.size >= 64) validators.delete(validators.keys().next().value!)
  validators.set(digest, result)
  return result
}

export function validateCompositionContract(value: unknown): CompositionContract {
  const contract = value as Partial<CompositionContract> | null
  if (!contract || contract.schemaVersion !== 1 || !['complete', 'accepted'].includes(contract.responseMode ?? '')
    || contract.inputSchema?.type !== 'object' || contract.outputSchema?.type !== 'object') {
    throw new Error('缺少有效的编排输入输出合同')
  }
  compile(contract as CompositionContract)
  return contract as CompositionContract
}

export function validateCompositionValue(contract: CompositionContract, direction: 'input' | 'output', value: unknown): Record<string, any> {
  const parsed = direction === 'input' ? structuredClone(value) : value
  const validate = compile(contract)[direction]
  if (!validate(parsed)) {
    const fields = validate.errors?.slice(0, 5).map(error => `${error.instancePath || '/'} ${error.message}`).join('；')
    throw new Error(`组合${direction === 'input' ? '输入' : '输出'}无效：${fields}`)
  }
  return parsed as Record<string, any>
}
