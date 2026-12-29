import { businessGitPathspec, businessIdentityPath, BUSINESS_VARIANT_ID, type BusinessIdentity } from '../../host/hep-assets/contracts/business-identity.ts'
import { readCommittedBusinessManifest } from '../../host/hep-assets/contracts/business-asset-contract.ts'
import { businessAncestorRef, isBusinessAncestor, readBusinessAssetHistory, type BusinessAssetHistory } from '../../host/hep-assets/contracts/business-git-history.ts'
import { readCommittedBusinessVariant, readFixedVariantHarness } from '../../host/hep-compute-variants/contracts/declarations.ts'
import { run } from './fsutil.mts'
import type { SnapshotReference } from './repository.mts'

const git = (root: string, ...args: string[]) => run('git', ['--no-replace-objects', '-C', root, ...args]).trim()

function assetIdentities(repository: string, commit: string): BusinessIdentity[] {
  const files = git(repository, 'ls-tree', '-r', '-z', '--name-only', commit, '--', 'agents').split('\0')
  const identities = new Map<string, BusinessIdentity>()
  for (const file of files) {
    const match = /^agents\/([a-z0-9-]+)\/(?:variants\/([^/]+)\/)?(harness\.yaml|variant\.json)$/u.exec(file)
    if (!match) continue
    const [_, id, variantId, name] = match
    if (variantId ? !BUSINESS_VARIANT_ID.test(variantId) : name !== 'harness.yaml') continue
    const identity = { id: id!, variantId }
    identities.set(businessIdentityPath(identity), identity)
  }
  return [...identities.values()]
}

function requireVersion(repository: string, commit: string, identity: BusinessIdentity) {
  const path = `${businessIdentityPath(identity)}/harness.yaml`
  if (git(repository, 'cat-file', '-t', `${commit}:${path}`) !== 'blob') {
    throw Error(`固定业务提交缺少 Harness：${commit}:${path}`)
  }
}

function retainVariant(repository: string, commit: string, id: string, variantId: string, refs: Map<string, string>) {
  const variant = readCommittedBusinessVariant(repository, id, variantId, commit)
  if (!variant) return
  readFixedVariantHarness(repository, variant)
  for (const fixed of [variant.source_commit, variant.parent_commit]) {
    if (fixed !== commit) refs.set(`refs/hep/versions/${fixed}`, fixed)
  }
  const relations = [[variant.parent_commit, variant.source_commit], [variant.source_commit, commit]] as const
  for (const [before, after] of relations) {
    if (before === after) continue
    if (!isBusinessAncestor(repository, before, after)) {
      throw Error(`当前交付缺少变体的有效父版本关系：${variant.source_id}`)
    }
    refs.set(businessAncestorRef(after, before), before)
  }
  if (variant.parent_commit !== commit) refs.set(businessAncestorRef(commit, variant.parent_commit), variant.parent_commit)
}

function verifyRetainedVariantTrees(repository: string, refs: Map<string, string>, active: ReadonlySet<string>) {
  for (const commit of new Set(refs.values())) {
    const files = git(repository, 'ls-tree', '-r', '-z', '--name-only', commit).split('\0')
    const unsupported = files.find(file => {
      const agent = /^agents\/([^/]+)\//u.exec(file)?.[1]
      if (agent && !active.has(agent)) return true
      return /^agents\/[^/]+\/(?:variants\/[^/]+\/)?dsh\//u.test(file)
        || /^(?:archive|evolution|registry\/agents)\//u.test(file)
    })
    if (unsupported) throw Error(`固定变体快照含退役业务资产：${commit}:${unsupported}`)
  }
}

export function businessSnapshotSelection(repository: string, commit: string) {
  const refs = new Map<string, string>()
  const active = new Set((readCommittedBusinessManifest(repository, commit)?.agents ?? [])
    .filter(entry => entry.status === 'active').map(entry => entry.agent_id))
  const entries: BusinessAssetHistory['entries'] = []
  for (const identity of assetIdentities(repository, commit)) {
    const { id, variantId } = identity
    requireVersion(repository, commit, identity)
    const latest = git(repository, 'log', '-1', '--format=%H', commit, '--', ...businessGitPathspec(identity))
    const original = readBusinessAssetHistory(repository, identity, latest)
    if (original && original !== commit) entries.push({ ...identity, commit: original })
    if (variantId && active.has(id)) retainVariant(repository, commit, id, variantId, refs)
  }
  verifyRetainedVariantTrees(repository, refs, active)
  const selected = [...refs].sort(([left], [right]) => left.localeCompare(right))
    .map(([ref, object]): SnapshotReference => ({ ref, object }))
  return { refs: selected, assetHistory: { schemaVersion: 1, entries } satisfies BusinessAssetHistory }
}
