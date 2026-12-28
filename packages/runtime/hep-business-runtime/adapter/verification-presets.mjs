const registryName = '@deepseek-ai/dsh-agent-preset-registry'
const presetName = '@deepseek-ai/dsh-agent-preset'
const enabled = row => row.disabled === undefined || row.disabled === false

export function verifyEvaluationPresets(entries, targetPreset, injectedTarget) {
  if (!Array.isArray(entries)) throw new Error('DSH composed config is not an entry list')

  const registries = entries.filter(row => row && enabled(row)
    && (row.id === 'agent-preset-registry' || row.name === registryName))
  const [registry] = registries
  if (registries.length !== 1 || registry.id !== 'agent-preset-registry' || registry.name !== registryName) {
    throw new Error('expected one enabled native agent preset registry declaration')
  }

  const matchesTarget = value => value === targetPreset
    || (value?.__jsExpr === 'process.env.DSH_EVAL_TARGET_PRESET' && injectedTarget === targetPreset)
  const { default: fallback, selectedDefault } = registry.config ?? {}
  if (!matchesTarget(fallback) || (selectedDefault != null && !matchesTarget(selectedDefault))) {
    throw new Error('agent preset registry default does not match the selected source preset')
  }

  const required = [targetPreset, 'evaluation-judge', 'scenario-analysis']
  if (new Set(required).size !== required.length) throw new Error('evaluation requires a distinct subject preset')
  for (const id of required) {
    const definitions = entries.filter(row => row?.name === presetName && enabled(row) && row.config?.id === id)
    if (definitions.length !== 1) throw new Error(`expected one enabled native preset declaration for ${id}`)
  }
  return { default: targetPreset, required }
}
