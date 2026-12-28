import type { Schema } from '../../contracts/parameter-schema.ts'
import { initialArguments, templateParameterSchema } from './debug-parameters.tsx'
import type { Capability, DebugKind, DebugResult, DiagnosticInputs, DiagnosticReceipt, ResultBasis } from './manager-types.ts'
import type { createDiagnosticRequests } from './diagnostic-requests.ts'

function rememberedCapability(value: DiagnosticInputs | undefined, kind: DebugKind, tool: string) {
  return kind === 'tools' ? tool : kind === 'templates' ? value?.templateUri : value?.uriText
}

function useTargetMemory(React: typeof import('react'), key: string, inputs: DiagnosticInputs,
  restore: (saved?: DiagnosticInputs) => void) {
  const savedTargets = React.useRef(new Map<string, DiagnosticInputs>())
  const previousTarget = React.useRef('')
  const latest = React.useRef(inputs)
  if (!previousTarget.current || previousTarget.current === key) latest.current = inputs
  React.useEffect(() => {
    if (previousTarget.current === key) return
    if (previousTarget.current) savedTargets.current.set(previousTarget.current, latest.current)
    previousTarget.current = key
    restore(savedTargets.current.get(key))
  }, [key])
  return latest
}

export function useDiagnosticDraft(React: typeof import('react'), defaultServer: string, requests: ReturnType<typeof createDiagnosticRequests>) {
  const [selected, setSelected] = React.useState('')
  const [toolName, setToolName] = React.useState('')
  const [argumentsText, setArgumentsText] = React.useState('{}')
  const [uriText, setUriText] = React.useState('')
  const [templateUri, setTemplateUri] = React.useState('')
  const [templateArguments, setTemplateArguments] = React.useState('{}')
  const [debugType, setDebugType] = React.useState<DebugKind>('tools')
  const [result, setResult] = React.useState<DebugResult | null>(null)
  const [resultBasis, setResultBasis] = React.useState<ResultBasis | null>(null)
  const toolDrafts = React.useRef(new Map<string, string>())
  const templateDrafts = React.useRef(new Map<string, string>())
  const initialTool = React.useRef('')
  const selectionKey = selected || defaultServer
  const inputs = { toolName, argumentsText, uriText, templateUri, templateArguments, debugType, result, resultBasis }

  const present = (receipt?: DiagnosticReceipt) => {
    setResult(receipt?.result ?? null)
    setResultBasis(receipt?.basis ?? null)
  }

  const currentInputs = useTargetMemory(React, selectionKey, inputs, saved => {
    const nextName = initialTool.current || saved?.toolName || ''
    setToolName(nextName)
    initialTool.current = ''
    const savedArguments = saved?.toolName === nextName ? saved.argumentsText : undefined
    setArgumentsText(toolDrafts.current.get(`${selectionKey}:${nextName}`) ?? savedArguments ?? '{}')
    setUriText(saved?.uriText ?? '')
    setTemplateUri(saved?.templateUri || '')
    setTemplateArguments(saved?.templateArguments ?? '{}')
    const kind = saved?.debugType || 'tools'
    const receipt = requests.receipt(`${selectionKey}:${kind}:${rememberedCapability(saved, kind, nextName)}`)
    setDebugType(kind)
    setResult(receipt?.result ?? saved?.result ?? null)
    setResultBasis(receipt?.basis ?? saved?.resultBasis ?? null)
  })

  const { current: tools } = toolDrafts
  const { current: templates } = templateDrafts
  const restore = (kind: DebugKind, name?: string) => present(requests.receipt(`${selectionKey}:${kind}:${name}`))
  return {
    ...inputs, selected, setSelected, selectionKey, setUriText, present,
    clearForRevision(revision?: string) {
      if (resultBasis && !resultBasis.targetKey.endsWith(`:${revision}`)) present()
    },
    selectResource(uri: string) { setUriText(uri); restore('resources', uri) },
    selectKind(kind: DebugKind) { setDebugType(kind); restore(kind, rememberedCapability(inputs, kind, toolName)) },
    selectTool(name: string, schema?: Schema) {
      tools.set(`${selectionKey}:${toolName}`, argumentsText)
      setToolName(name)
      setArgumentsText(tools.get(`${selectionKey}:${name}`) ?? initialArguments(schema))
      restore('tools', name)
    },
    selectTemplate(uri: string) {
      templates.set(`${selectionKey}:${templateUri}`, templateArguments)
      setTemplateUri(uri)
      setTemplateArguments(templates.get(`${selectionKey}:${uri}`) ?? initialArguments(templateParameterSchema(uri)))
      restore('templates', uri)
    },
    updateArguments(value: string) { tools.set(`${selectionKey}:${toolName}`, value); setArgumentsText(value) },
    updateTemplateArguments(value: string) { templates.set(`${selectionKey}:${templateUri}`, value); setTemplateArguments(value) },
    primeTool(serverId: string, name: string, schema?: Schema) {
      initialTool.current = serverId === selectionKey ? '' : name
      setToolName(name)
      setArgumentsText(tools.get(`${serverId}:${name}`) ?? initialArguments(schema))
      setDebugType('tools')
      present()
    },
    acceptTools(discovered?: Capability[]) {
      const update = discoveryDraft(currentInputs.current, discovered, tools, selectionKey)
      if (!update) return
      setToolName(update.name)
      setArgumentsText(update.argumentsText)
      if (update.changed) restore('tools', update.name)
    },
  }
}

function discoveryDraft(current: DiagnosticInputs, discovered: Capability[] | undefined, tools: Map<string, string>, key: string) {
  const next = discovered?.find(tool => tool.name === current.toolName) ?? discovered?.[0]
  if (!next) return
  const saved = tools.get(`${key}:${next.name}`)
  const changed = next.name !== current.toolName
  if (!changed && (saved !== undefined || current.argumentsText !== '{}')) return
  if (changed && current.toolName) tools.set(`${key}:${current.toolName}`, current.argumentsText)
  return { name: next.name, argumentsText: saved ?? initialArguments(next.inputSchema), changed }
}
