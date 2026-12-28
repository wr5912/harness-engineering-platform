import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { asciiConfirmationJson } from './managed-instance-confirmation-json.mts'

type Json = Record<string, unknown>
type Options = { name: string; port: number; mode: string; replace?: boolean; expected_launch_digest?: string;
  expected_asset_digest?: string; expected_generation_digest?: string; apply_source_mcp?: boolean }
type LaunchConfirmation = { options: Options; contract: Json; current: Json | null }
const keyPattern = /^[a-f0-9]{64}$/
const digestPattern = /^sha256:[a-f0-9]{64}$/
const bindingFields = ['source_digest', 'access_mode', 'access_protocol', 'identity_mode', 'feedback_mode', 'provider_bindings',
  'provider_config_sha256', 'expected_runtime_bundle']
const invalidPreview = '启动预览已失效，请重新预览；本次未执行'
const changedPreview = '启动输入与预览不一致，请重新预览；本次未执行'

export class LaunchConfirmationError extends Error {}

function object(value: unknown): Json {
  if (value == null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new LaunchConfirmationError(invalidPreview)
  return value as Json
}

function launchConfirmationPlan({ options, contract, current }: LaunchConfirmation) {
  const saved = current ?? {}, business = object(contract.business_control), observed = object(saved.asset_load)
  const image = object(contract.image)
  return {
    name: options.name, port: options.port, mode: options.mode, replace: Boolean(options.replace),
    source: [contract.source_id, contract.source_ref ?? null],
    ...(contract.workspace_mode ? { workspace_mode: contract.workspace_mode } : {}),
    registered: [saved.instance_id, saved.source_id, saved.created_at, object(saved.business_control).runtime_generation,
      observed.container_id, observed.started_at],
    reload: [options.expected_asset_digest, options.expected_generation_digest, Boolean(options.apply_source_mcp)],
    binding: Object.fromEntries(bindingFields.map(field => [field, business[field] ?? null])),
    image: ['image_id', 'build_fingerprint', 'platform'].map(field => image[field]),
    environment: Object.hasOwn(contract, 'runtime_environment_values') ? contract.runtime_environment_values : {},
    environment_sources: Object.hasOwn(contract, 'runtime_environment_sources') ? contract.runtime_environment_sources : {},
    model: object(contract.model_policy).sha256 ?? null,
    ...(Object.hasOwn(contract, 'plugin_release') ? { plugin_release: contract.plugin_release } : {}),
  }
}

export function confirmManagedInstanceLaunch(input: LaunchConfirmation, key: string) {
  const expected = input.options.expected_launch_digest
  if (!key && !expected) return undefined
  if (key.length !== 64 || !keyPattern.test(key) || expected && (expected.length !== 71 || !digestPattern.test(expected))) {
    throw new LaunchConfirmationError(invalidPreview)
  }
  const digest = 'sha256:' + createHmac('sha256', Buffer.from(key, 'hex')).update(asciiConfirmationJson(launchConfirmationPlan(input))).digest('hex')
  if (expected && !timingSafeEqual(Buffer.from(expected), Buffer.from(digest))) throw new LaunchConfirmationError(changedPreview)
  return digest
}

if (import.meta.main) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8')) as LaunchConfirmation
    console.log(JSON.stringify({ launch_digest: confirmManagedInstanceLaunch(input, process.env.HEP_INSTANCE_PREVIEW_KEY ?? '') }))
  } catch (error) {
    console.error(error instanceof LaunchConfirmationError ? error.message : '无法核对启动预览；本次未执行')
    process.exitCode = 1
  }
}
