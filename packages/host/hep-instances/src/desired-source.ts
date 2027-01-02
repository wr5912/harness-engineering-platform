export function instanceDesiredSource(manifest: Record<string, unknown>) {
  const source = manifest.source_id
  if (typeof source !== 'string') return undefined
  if (source.startsWith('experiment:')) throw new Error('该实例的研究来源已退役。请在新架构站点按业务 Git 版本创建实例。')
  return source
}
