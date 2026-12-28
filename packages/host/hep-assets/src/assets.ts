import { businessAsset, businessCatalogAsync, businessDetailAsync, businessEdit, businessListAsync, businessRead, businessSource } from '@harness-engineering-platform/hep-assets/source'
import { documentOperation } from './document-operations.ts'
import { readResearchReference } from './knowledge.ts'
import { businessQuality } from './business-quality.ts'

export { assetText } from './asset-text.ts'
export { validateAssetSyntax } from './asset-syntax.ts'
export { readFixedAsset } from './fixed-asset.ts'
export { createAssetRequest } from './management.ts'
export { createBusinessAssetRequest } from './agent-request.ts'
export { applyTaskAssembly, previewTaskAssembly, type TaskAssemblyInput } from './task-assembly.ts'
export { discoverTaskCapabilities, type CapabilityOptions } from './task-capabilities.ts'

export function createAssetOperations(dataRoot: () => string, signal: AbortSignal) {
  function root() {
    signal.throwIfAborted()
    return dataRoot()
  }
  return {
    listAgents: (catalog = false) => catalog ? businessCatalogAsync(root(), signal, true) : businessListAsync(root(), signal),
    readAgent: (source: string) => businessDetailAsync(root(), source, signal),
    checkAgentQuality: (id: string, options: Parameters<typeof businessQuality>[2]) => {
      const source = businessSource(root(), `business:${id}`)
      return businessQuality(source.repository_root, id, options, signal)
    },
    resolveSource: (source: string) => businessSource(root(), source),
    readFile: (source: string, path: string) => businessRead(root(), source, path),
    inspectFile: (source: string, path: string) => businessAsset(root(), source, path),
    diff(before: string, after: string, path: string) {
      const previous = businessAsset(root(), before, path), current = businessAsset(root(), after, path)
      return { path, before: previous, after: current, changed: previous.kind !== current.kind || previous.sha256 !== current.sha256 }
    },
    previewChanges: (source: string, edits: Record<string, unknown>[]) => businessEdit(root(), source, edits, true, signal),
    applyChanges: (source: string, edits: Record<string, unknown>[]) => businessEdit(root(), source, edits, false, signal),
    documentOperation: (action: string, input: Record<string, unknown>) => documentOperation(root(), action, input),
    describeKnowledge: (topic: unknown) => readResearchReference(root(), topic),
  }
}

export type AssetOperations = ReturnType<typeof createAssetOperations>
