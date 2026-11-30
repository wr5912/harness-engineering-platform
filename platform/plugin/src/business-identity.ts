export const BUSINESS_AGENT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const BUSINESS_VARIANT_ID = /^VAR-[A-Za-z0-9][A-Za-z0-9_-]{0,90}$/

export type BusinessIdentity = { id: string; tag?: string; variantId?: string }

export function businessIdentity(selector: string): BusinessIdentity {
  const value = selector.replace(/^business:/, ''), separator = value.indexOf('@')
  const target = separator < 0 ? value : value.slice(0, separator)
  const rawTag = separator < 0 ? undefined : value.slice(separator + 1)
  const [id, type, variantId, ...rest] = target.split('/')
  if (!BUSINESS_AGENT_ID.test(id)) throw new Error('业务智能体 ID 无效')
  if (type === undefined) return { id, tag: rawTag === undefined ? undefined : decodeURIComponent(rawTag) }
  if (!selector.startsWith('business:') || type !== 'variants' || !variantId || rest.length || !BUSINESS_VARIANT_ID.test(variantId)) {
    throw new Error('业务算力变体身份无效')
  }
  if (rawTag !== undefined && !/^[a-f0-9]{40}$/.test(rawTag)) throw new Error('算力变体须使用 40 位 Git 提交')
  return { id, variantId, tag: rawTag }
}

/** 已登记和已运行的变体必须绑定具体提交，只有编辑与定位入口接收草稿。 */
export function readBusinessIdentity(value: unknown, allowVariantDraft = false): BusinessIdentity | undefined {
  if (typeof value !== 'string' || !value.startsWith('business:')) return
  try {
    const identity = businessIdentity(value)
    if (identity.tag === '' || (identity.tag && /[\u0000-\u0020\u007f\\]/.test(identity.tag))) return
    if (identity.variantId && !identity.tag && !allowVariantDraft) return
    return identity
  } catch { return }
}

export function businessIdentityPath({ id, variantId }: BusinessIdentity): string {
  return `agents/${id}${variantId ? `/variants/${variantId}` : ''}`
}

export function businessSelector({ id, variantId, tag }: BusinessIdentity): string {
  return `business:${id}${variantId ? `/variants/${variantId}` : ''}${tag === undefined ? '' : `@${encodeURIComponent(tag)}`}`
}

/** 保留目录只在该资产根上生效，运行资产中的同名路径照常纳入。 */
export function businessAssetRootExclusions(variantId?: string): string[] {
  return variantId ? ['variant.json'] : ['variants']
}

export function businessGitPathspec(identity: BusinessIdentity): string[] {
  const path = businessIdentityPath(identity)
  return [path, ...businessAssetRootExclusions(identity.variantId).map(name => `:(exclude,literal)${path}/${name}`)]
}
