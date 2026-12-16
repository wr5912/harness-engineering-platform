import { currentCompositionVersion, type Catalog, type CompositionConfig } from '../contracts/composition-catalog.ts'
import { compositionWorkflow } from '../contracts/composition-definition.ts'
import type { CompositionExtension } from '../contracts/composition-runtime.ts'

export function executableCatalog(catalog: Catalog, extension?: CompositionExtension): Catalog {
  const providers = extension?.providerSnapshot?.()
  const available = (config: CompositionConfig, path = new Set<string>()): boolean => {
    let runtime = extension
    try { runtime = providers?.select(config)?.runtime ?? extension }
    catch { return false }
    if (config.provider && !providers) return false
    const workflow = compositionWorkflow(config, runtime)
    if (config.engine === 'lfx' && config.flowDigest && (runtime?.lfxAdapter || runtime?.loadFrozenWorkflow)) return true
    if (config.workflow && !workflow) return false
    if (config.kind === 'workflow') return Boolean(workflow?.execute)
    if (config.kind === 'threat-stage') return Boolean(runtime?.threat)
    if (config.kind === 'composite') return (config.steps ?? []).every(step => {
      const key = `${step.compositionId}:${step.versionId}`
      if (path.has(key)) return false
      const child = currentCompositionVersion(catalog.compositions.find(entry => entry.id === step.compositionId), step.versionId)?.config
      return Boolean(child && available(child, new Set([...path, key])))
    })
    return !config.flow || Boolean(runtime?.flow)
  }
  return { ...catalog, compositions: catalog.compositions.filter(entry => entry.published && available(entry.published)) }
}
