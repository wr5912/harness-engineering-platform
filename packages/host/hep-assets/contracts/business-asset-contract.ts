import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import { load } from 'js-yaml'
import { major, satisfies, valid } from 'semver'
import type { HomeExample } from '@harness-engineering-platform/hep-context/platform-rpc'
import metadata from '../package.json' with { type: 'json' }
import { AssetOperationError } from './asset-error.ts'
import { dataPath, sha256 } from './asset-files.ts'

export const assetContractPath = metadata.hepAssetContractPath
export const nativeHarnessContractPath = 'contract/asset-contract.v2.schema.json'
export const currentHarnessContractPath = metadata.hepHarnessAssetContractPath
const contractPaths = { 1: assetContractPath, 2: nativeHarnessContractPath, 3: currentHarnessContractPath } as const
export type AssetContractMajor = keyof typeof contractPaths
const definitions = ['harness', 'manifest', 'releaseManifest'] as const
type Definition = typeof definitions[number] | 'variantRegistration'
type Contract = {
  version: string
  range: string
  sha256: string
  validators: Partial<Record<Definition, ValidateFunction>>
}
type BusinessManifest = {
  agents?: Array<{ agent_id: string; status: string; path: string }>
  home_example?: HomeExample
}

const compiled = new Map<string, Contract>()

function git(repository: string, args: string[]): Buffer {
  const result = spawnSync('git', args, { cwd: repository })
  if (result.status !== 0) throw Error(`无法读取业务合同的 Git 对象：${result.error?.message ?? result.stderr.toString().trim()}`)
  return result.stdout
}

function contractBytes(repository: string, assetContractPath: string, commit?: string | null): Buffer | undefined {
  if (!commit) {
    const file = dataPath(repository, assetContractPath)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat) {
      if (!stat.isFile()) throw Error(`业务合同必须是普通文件：${assetContractPath}`)
      return readFileSync(file)
    }
    if (commit === null || !existsSync(join(repository, '.git'))) return undefined
  }
  const tree = git(repository, ['ls-tree', commit ?? 'HEAD', '--', assetContractPath])
  if (!tree.length) return undefined
  if (!commit) throw Error(`业务合同在工作树中缺失：${assetContractPath}`)
  if (!/^100(?:644|755) blob /.test(tree.toString())) throw Error(`业务合同必须是普通文件：${assetContractPath}`)
  return git(repository, ['show', `${commit}:${assetContractPath}`])
}

/** 显式传 null 时只读取工作树，适用于不需要 Git 版本信息的展示。 */
export function readBusinessAssetContract(repository: string, commit?: string | null, contractMajor: AssetContractMajor = 1): Contract | undefined {
  const path = contractPaths[contractMajor]
  const bytes = contractBytes(repository, path, commit)
  if (!bytes) return undefined
  const digest = sha256(bytes)
  const key = `${contractMajor}:${digest}`
  const cached = compiled.get(key)
  if (cached) return cached
  const schema = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (schema?.$schema !== 'https://json-schema.org/draft/2020-12/schema') throw Error('业务资产合同须使用 JSON Schema Draft 2020-12')
  const id = typeof schema?.$id === 'string' ? schema.$id : ''
  const version = valid(/^https:\/\/schemas\.hep-lab\.invalid\/business\/asset-contract\/([^/]+)\/schema\.json$/.exec(id)?.[1] ?? '')
  const range = contractMajor === 1 ? metadata.hepAssetContract : metadata.hepHarnessAssetContract
  if (!version || major(version) !== contractMajor || !satisfies(version, range)) throw Error(`业务资产合同版本不兼容（${id || '缺少 $id'}），平台要求 ${range}`)
  const ajv = new Ajv2020({ allErrors: true, strict: true })
  ajv.addSchema(schema)
  const names: Definition[] = contractMajor === 1 ? [...definitions] : ['harness']
  if (contractMajor === 1 && schema.$defs?.variantRegistration) names.push('variantRegistration')
  const validators = Object.fromEntries(names.map(name => [name, ajv.compile({ $ref: `${id}#/$defs/${name}` })]))
  const contract = { version, range, sha256: digest, validators }
  if (compiled.size >= 16) compiled.delete(compiled.keys().next().value!)
  compiled.set(key, contract)
  return contract
}

export function validateBusinessHarness(repository: string, value: unknown, path: string, commit?: string | null): void {
  const version = (value as { schema_version?: string } | null)?.schema_version
  if (version !== '2.0' && version !== '3.0') {
    validateBusinessAsset(readBusinessAssetContract(repository, commit), 'harness', value, path)
    if (version !== undefined && version !== '1.0') throw Error(`${path} 的 Harness 版本不受支持`)
    return
  }
  const contractMajor = version === '3.0' ? 3 : 2
  const contract = readBusinessAssetContract(repository, commit, contractMajor)
  if (!contract) throw Error(`${path} 缺少同版本业务资产合同：${contractPaths[contractMajor]}`)
  validateBusinessAsset(contract, 'harness', value, path)
}

/** 研发写入使用当前合同。固定 Git 来源的读取仍按其声明的历史合同。 */
export function validateAuthoredBusinessHarness(repository: string, value: unknown, path: string, commit?: string | null): void {
  if ((value as { schema_version?: string } | null)?.schema_version !== '3.0') {
    throw new AssetOperationError('invalid_asset', `${path} 必须使用 Harness v3 和 dsh-home/`)
  }
  try { validateBusinessHarness(repository, value, path, commit) }
  catch (error) { throw new AssetOperationError('invalid_asset', (error as Error).message) }
}

export function validateBusinessAsset(contract: Contract | undefined, definition: Definition, value: unknown, path: string): void {
  if (!contract) return
  const validate = contract.validators[definition]
  if (!validate || validate(value)) return
  const details = validate.errors?.slice(0, 5).map(error => {
    const property = error.params.additionalProperty ?? error.params.missingProperty
    return `${error.instancePath || '/'} ${error.message}${property ? ` (${property})` : ''}`
  }).join('；')
  throw Error(`${path} 与业务资产合同 ${contract.version} 不符：${details}`)
}

export function readBusinessManifest(repository: string, contract: Contract | null | undefined = readBusinessAssetContract(repository)): BusinessManifest | undefined {
  const file = dataPath(repository, 'manifest.yaml')
  const manifest = existsSync(file) ? load(readFileSync(file, 'utf8')) as BusinessManifest | undefined : undefined
  validateBusinessAsset(contract ?? undefined, 'manifest', manifest, 'manifest.yaml')
  return manifest
}

export function readCommittedBusinessManifest(repository: string, revision: string): BusinessManifest | undefined {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw Error('业务目录需指定完整 Git 提交')
  const bytes = contractBytes(repository, 'manifest.yaml', revision)
  const manifest = bytes && load(bytes.toString('utf8')) as BusinessManifest | undefined
  validateBusinessAsset(readBusinessAssetContract(repository, revision), 'manifest', manifest, 'manifest.yaml')
  return manifest
}

export function verifyBusinessAssetCatalog(repository: string): Omit<Contract, 'validators'> {
  const contract = readBusinessAssetContract(repository)
  if (!contract) throw Error(`缺少业务资产合同：${assetContractPath}`)
  for (const [definition, path] of [['manifest', 'manifest.yaml'], ['releaseManifest', 'release-manifest.yaml']] as const) {
    validateBusinessAsset(contract, definition, load(readFileSync(dataPath(repository, path), 'utf8')), path)
  }
  return { range: contract.range, version: contract.version, sha256: contract.sha256 }
}
