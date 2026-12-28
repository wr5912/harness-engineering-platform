export function instanceDesiredSource(manifest: Record<string, unknown>) {
  const source = manifest.source_id
  if (typeof source !== 'string') return undefined
  if (!source.startsWith('experiment:')) return source
  const id = manifest.agent_id ?? /^experiment:(?:EXP|VAR)-(.+)-[0-9]{3}(?:-[mf]-r[0-9a-f]{12}|-r[0-9a-f]{12})?$/.exec(source)?.[1]
  if (typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw new Error('实例来源缺少业务智能体身份')
  return `business:${id}`
}
