import { businessAsset, businessDetailAsync, businessEdit, businessListAsync, businessRead, businessSource } from './business-source.ts'
import { readResearchReference } from './research.ts'

export function createAssetOperations(dataRoot: () => string, signal: AbortSignal) {
  function root() {
    signal.throwIfAborted()
    return dataRoot()
  }
  return {
    listAgents: () => businessListAsync(root(), signal),
    readAgent: (source: string) => businessDetailAsync(root(), source, signal),
    resolveSource: (source: string) => businessSource(root(), source),
    readFile: (source: string, path: string) => businessRead(root(), source, path),
    inspectFile: (source: string, path: string) => businessAsset(root(), source, path),
    diff(before: string, after: string, path: string) {
      const previous = businessAsset(root(), before, path), current = businessAsset(root(), after, path)
      return { path, before: previous, after: current, changed: previous.kind !== current.kind || previous.sha256 !== current.sha256 }
    },
    previewChanges: (source: string, edits: Record<string, unknown>[]) => businessEdit(root(), source, edits, true, signal),
    applyChanges: (source: string, edits: Record<string, unknown>[]) => businessEdit(root(), source, edits, false, signal),
    describeKnowledge: (topic: unknown) => readResearchReference(root(), topic),
  }
}

export type AssetOperations = ReturnType<typeof createAssetOperations>
