import manifest from '../resources/directory-layout.json' with { type: 'json' }

type LayoutDefinition = {
  directories?: string[]
  owned?: Record<string, string>
  checks?: Record<string, string>
  strictFiles?: string[]
  files?: string[]
  sockets?: string[]
  forbiddenChildren?: Record<string, string[]>
  requiredChildren?: Record<string, string[]>
  include?: Record<string, string | string[]>
}
type GcRuleDefinition = { layout: string; kind: string; directory: string; retentionDays: number }
export type LayoutContract = {
  schemaVersion: number
  repositories: typeof manifest.repositories
  splitWorkspace: typeof manifest.splitWorkspace
  segments: Record<string, string>
  layouts: Record<string, LayoutDefinition>
  standaloneRequired: string[]
  gc: {
    temporary: GcRuleDefinition[]
    stagingDirectories: Record<string, string>
    receiptDirectories: Record<string, string>
    runtimeBundleLink: { directory: string; name: string; target: string }
  }
}

function repositoryMetadata(definition: LayoutDefinition): LayoutDefinition {
  if (definition.owned?.['.git'] !== 'Git') return definition
  // 从已登记的 Git 仓边界识别源码工作流。数据目录沿用安装介质的原合同。
  return { ...definition, owned: { '.github': '仓库工作流', ...definition.owned } }
}

export const contract: LayoutContract = {
  ...manifest,
  layouts: Object.fromEntries(Object.entries(manifest.layouts).map(([name, layout]) => [name, repositoryMetadata(layout)])),
}
if (contract.schemaVersion !== 2) throw new Error('目录合同版本不受支持')
