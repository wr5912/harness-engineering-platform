import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import { load } from 'js-yaml'
import { satisfies, valid } from 'semver'
import metadata from '../package.json' with { type: 'json' }
import { dataPath, sha256 } from './tasks/files.ts'
import type { HomeExample } from './protocol.ts'

export const assetContractPath = 'contract/asset-contract.v1.schema.json'
const definitions = ['harness', 'manifest', 'releaseManifest'] as const
type Definition = typeof definitions[number] | 'variantRegistration'
type Contract = {
  version: string
  range: string
  sha256: string
  validators: Record<typeof definitions[number], ValidateFunction> & { variantRegistration?: ValidateFunction }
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

function contractBytes(repository: string, commit?: string | null): Buffer | undefined {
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
export function readBusinessAssetContract(repository: string, commit?: string | null): Contract | undefined {
  const bytes = contractBytes(repository, commit)
  if (!bytes) return undefined
  const digest = sha256(bytes)
  const cached = compiled.get(digest)
  if (cached) return cached
  const schema = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (schema?.$schema !== 'https://json-schema.org/draft/2020-12/schema') throw Error('业务资产合同须使用 JSON Schema Draft 2020-12')
  const id = typeof schema?.$id === 'string' ? schema.$id : ''
  const version = valid(/^https:\/\/schemas\.hep-lab\.invalid\/business\/asset-contract\/([^/]+)\/schema\.json$/.exec(id)?.[1] ?? '')
  const range = metadata.hepAssetContract
  if (!version || !satisfies(version, range)) throw Error(`业务资产合同版本不兼容（${id || '缺少 $id'}），平台要求 ${range}`)
  const ajv = new Ajv2020({ allErrors: true, strict: true })
  ajv.addSchema(schema)
  const validators = {
    harness: ajv.compile({ $ref: `${id}#/$defs/harness` }),
    manifest: ajv.compile({ $ref: `${id}#/$defs/manifest` }),
    releaseManifest: ajv.compile({ $ref: `${id}#/$defs/releaseManifest` }),
    ...(schema.$defs?.variantRegistration ? { variantRegistration: ajv.compile({ $ref: `${id}#/$defs/variantRegistration` }) } : {}),
  }
  const contract = { version, range, sha256: digest, validators }
  if (compiled.size >= 16) compiled.delete(compiled.keys().next().value!)
  compiled.set(digest, contract)
  return contract
}

export function validateBusinessAsset(contract: Contract | undefined, definition: Definition, value: unknown, path: string): void {
  if (!contract) return // 合同启用前的固定提交和离线工作区仍由原有装载规则校验。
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

export function verifyBusinessAssetCatalog(repository: string): Omit<Contract, 'validators'> {
  const contract = readBusinessAssetContract(repository)
  if (!contract) throw Error(`缺少业务资产合同：${assetContractPath}`)
  for (const [definition, path] of [['manifest', 'manifest.yaml'], ['releaseManifest', 'release-manifest.yaml']] as const) {
    validateBusinessAsset(contract, definition, load(readFileSync(dataPath(repository, path), 'utf8')), path)
  }
  return { range: contract.range, version: contract.version, sha256: contract.sha256 }
}
