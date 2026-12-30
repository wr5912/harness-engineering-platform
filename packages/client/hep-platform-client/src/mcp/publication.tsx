import { CHANNEL, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import type { CompositionEntry } from '@harness-engineering-platform/hep-mcp/composition-catalog'
import { withUiRequestTimeout } from '../ui-request.ts'

export type PublicationReceipt = { proof?: { contractDigest?: string; implementationDigest: string; candidateDigest: string }; versionId: string; revision: string; state: 'pending' | 'confirmed' | 'observed'; reviewable?: boolean }
export type PublicationReceipts = Record<string, PublicationReceipt>
export type PublicationPreview = { candidateVersionId: string; candidateDigest: string; version: { implementationDigest: string } }
const versionDigest = /^[0-9a-f]{64}$/

export function publicationStorageKey(value: { workspace_id?: string }) {
  return `hep:mcp-publications:${document.baseURI}:${value.workspace_id ?? 'legacy'}`
}

export function savedPublications(key: string): PublicationReceipts {
  try {
    const values = JSON.parse(sessionStorage.getItem(key) ?? '{}')
    return Object.fromEntries(Object.entries(values as PublicationReceipts).filter(([id, item]) =>
      /^[a-z0-9-]{1,80}$/.test(id) && item && versionDigest.test(item.versionId) && typeof item.revision === 'string'
      && ['pending', 'confirmed', 'observed'].includes(item.state)))
  } catch { return {} }
}

export function recoverPublications(receipts: PublicationReceipts, entries: CompositionEntry[], checked: boolean) {
  const recovered: PublicationReceipts = {}
  for (const [id, receipt] of Object.entries(receipts)) {
    if (receipt.state !== 'pending') continue
    const entry = entries.find(item => item.id === id)
    if (entry?.publishedVersionId === receipt.versionId) {
      recovered[id] = { ...receipt, state: 'observed' }
      continue
    }
    const reviewable = Boolean(entry?.draft && checked)
    if (reviewable !== Boolean(receipt.reviewable)) recovered[id] = { ...receipt, reviewable }
  }
  return Object.keys(recovered).length ? { ...receipts, ...recovered } : receipts
}

export async function readPublicationPreview(rpc: PlatformPageProps['rpc'], payload: Record<string, unknown>, current: any): Promise<PublicationPreview> {
  let dry = current
  if (dry?.mode !== 'dry' || dry.previewRevision !== payload.revision || !dry.candidateVersionId) {
    const preview = await withUiRequestTimeout(rpc.call(CHANNEL, 'mcp/dryRunComposition', payload), '候选发布版本读取')
    if (!preview.ok) throw new Error(preview.error.message)
    dry = preview.value
  }
  if (!versionDigest.test(dry?.candidateVersionId) || !versionDigest.test(dry?.candidateDigest)
    || !versionDigest.test(dry?.version?.implementationDigest)) throw new Error('未取得完整的候选发布版本，请刷新后重新预览。')
  return dry
}

export async function requestPublication(rpc: PlatformPageProps['rpc'], payload: Record<string, unknown>) {
  const response = await rpc.call(CHANNEL, 'mcp/publishComposition', payload)
  if (!response.ok && ['aborted', 'module_request_failed'].includes(response.error.code)) throw new Error(response.error.message)
  return response
}

export function confirmedReceipt(receipt: PublicationReceipt, publication: NonNullable<PublicationReceipt['proof']> & { verified?: boolean }): PublicationReceipt {
  const { verified, contractDigest, implementationDigest, candidateDigest } = publication
  return { ...receipt, state: 'confirmed', ...(verified && { proof: { contractDigest, implementationDigest, candidateDigest } }) }
}

export function renderPublicationVersion(publication: PublicationReceipt) {
  return <>
    <p>版本 ID：<code>{publication.versionId}</code></p>
    {publication.proof && <details><summary>已回读核对发布版本和实现</summary>
      <p>候选 <code>{publication.proof.candidateDigest}</code></p>
      <p>实现 <code>{publication.proof.implementationDigest}</code></p>
      {publication.proof.contractDigest && <p>合同 <code>{publication.proof.contractDigest}</code></p>}
    </details>}
  </>
}
