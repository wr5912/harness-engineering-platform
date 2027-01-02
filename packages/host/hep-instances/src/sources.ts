import { resolve } from 'node:path'
import { gatewayHttpsStatus } from '@harness-engineering-platform/hep-business-control/gateway-https-control'
import { businessSources, businessVersionCatalogAsync } from '@harness-engineering-platform/hep-assets/source'
import type { GatewayProviderRegistration, InstanceProviderBindings } from '@harness-engineering-platform/hep-business-control/contract'
import { redactInstanceText as redact } from '@harness-engineering-platform/hep-context/redaction'
import type { ModelSelection } from '../contracts/actions.ts'
import { businessAccess } from '../contracts/gateway-registration.ts'
import type { InstanceVariantSource, InstanceVariantSourceDirectory } from '../contracts/variant-sources.ts'

interface RegisteredSource {
  source_id: string
  experiment_id: string
  agent_id: string
  source_ref?: string
  variant_name?: string
  profile: 'web' | 'sdk'
  selectable: boolean
  reason: string
  model_binding?: ModelSelection
}

type ProviderRegistration = Pick<GatewayProviderRegistration, 'id' | 'kind' | 'name' | 'description'>
interface ProviderDirectory {
  listServices(): ProviderRegistration[]
  resolveBindings(bindings: InstanceProviderBindings, mode: 'web'): void
  prepareSdkMachineBinding?(selection: { agentId: string; instanceId: string; subjectId: string; providers: InstanceProviderBindings }): string | Promise<string>
}
export type ProviderDirectorySource = () => ProviderDirectory | undefined
export type VariantSourceDirectory = () => InstanceVariantSourceDirectory | undefined
export function validateInstalledBindings(source: ProviderDirectorySource | undefined, bindings: InstanceProviderBindings | undefined) {
  if (!source || !bindings || !Object.values(bindings).some(Boolean)) return
  const directory = source()
  if (!directory) throw new Error('已选择控制提供方，但业务控制目录尚未装载')
  directory.resolveBindings(bindings, 'web')
}

function ordinarySources(business: ReturnType<typeof businessSources>, versions: Awaited<ReturnType<typeof businessVersionCatalogAsync>>,
  variantSources: ReadonlySet<string>): RegisteredSource[] {
  const sources: RegisteredSource[] = []
  for (const id of [...new Set([...Object.keys(business.sources), ...Object.keys(business.errors)])].sort()) {
    const source = business.sources[id]
    const ordinaryVersions = Object.hasOwn(versions, id) ? versions[id]!.filter((version: { source_id: string }) => !variantSources.has(version.source_id)) : []
    for (const version of [{ source_id: `business:${id}`, tag: '当前工作树' }, ...ordinaryVersions]) sources.push({
      source_id: version.source_id, experiment_id: version.source_id, agent_id: id,
      ...('commit' in version ? { source_ref: `git:${version.commit}` } : {}),
      profile: source?.profile === 'sdk' ? 'sdk' : 'web', selectable: !business.errors[id],
      reason: business.errors[id] ?? `业务仓 · ${version.tag}`,
      ...(source?.harness_runtime?.model_bindings?.main ? { model_binding: source.harness_runtime.model_bindings.main } : {}),
    })
  }
  return sources
}

function variantSource(variant: InstanceVariantSource): RegisteredSource {
  const source = { source_id: variant.source_id, experiment_id: variant.source_id, agent_id: variant.agent_id,
    source_ref: variant.source_ref, variant_name: variant.variant_name }
  if ('error' in variant) return { ...source, profile: 'web', selectable: false, reason: redact(variant.error) }
  return { ...source, profile: variant.profile, model_binding: variant.model_binding, selectable: true,
    reason: variant.compute_tier === 'low' ? '低算力变体' : '中算力变体' }
}

export async function listSources(assetRoot: string, signal?: AbortSignal, directory?: ProviderDirectorySource,
  variantDirectory?: VariantSourceDirectory): Promise<{ sources: RegisteredSource[]; business_gateway_available: boolean; business_https_available: boolean; provider_registrations?: ProviderRegistration[] }> {
  signal?.throwIfAborted()
  const business = businessSources(assetRoot)
  const versions = await businessVersionCatalogAsync(assetRoot, Object.keys(business.sources), signal)
  signal?.throwIfAborted()
  const provider = variantDirectory?.()
  const variants = provider && resolve(provider.dataRoot) === resolve(assetRoot) ? provider.list(signal) : []
  const variantSources = new Set(variants.map(variant => variant.source_id))
  const sources = [...ordinarySources(business, versions, variantSources), ...variants.map(variantSource)]
  const access = await businessAccess(assetRoot).then(value => value, () => undefined)
  const businessGatewayAvailable = !!access
  const https = await gatewayHttpsStatus(assetRoot, access?.gateway.https, signal)
  const installed = directory?.()?.listServices()
  const providerRegistrations = (access?.gateway as { providerRegistrations?: ProviderRegistration[] } | undefined)?.providerRegistrations
  return { sources: sources.sort((a, b) => a.agent_id.localeCompare(b.agent_id)
      || Number(b.source_id.startsWith('business:')) - Number(a.source_id.startsWith('business:'))
      || b.experiment_id.localeCompare(a.experiment_id, 'en', { numeric: true })),
    business_gateway_available: businessGatewayAvailable, business_https_available: !['unconfigured', 'unavailable'].includes(https.state),
    ...(providerRegistrations ? { provider_registrations: installed ?? providerRegistrations.map(({ id, kind, name, description }) => ({ id, kind, ...(name ? { name } : {}), ...(description ? { description } : {}), ...(directory ? { available: false } : {}) })) } : {}) }
}
