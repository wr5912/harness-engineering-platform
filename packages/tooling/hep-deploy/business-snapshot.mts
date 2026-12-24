import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { load } from 'js-yaml'
import { businessGitPathspec, businessIdentity, BUSINESS_VARIANT_ID, type BusinessIdentity } from '../../host/hep-assets/contracts/business-identity.ts'
import { businessAncestorRef, businessAssetHistoryRef, isBusinessAncestor, readBusinessAssetHistory } from '../../host/hep-assets/contracts/business-git-history.ts'
import { run } from './fsutil.mts'
import { type SnapshotReference } from './repository.mts'

const git = (root: string, ...args: string[]) => run('git', ['--no-replace-objects', '-C', root, ...args]).trim()
const versionCommit = /^[a-f0-9]{40}$/u

function fixedBusinessVersions(data: string, revision: string) {
  if (!existsSync(join(data, '.git'))) return []
  const files = git(data, 'ls-tree', '-r', '-z', '--name-only', revision, '--', 'registry/agents').split('\0').filter(Boolean)
  return files.filter(file => /\.(?:yaml|yml)$/u.test(file)).flatMap(file => {
    const record = load(git(data, 'show', revision + ':' + file)) as { source_ref?: unknown }
    const source = record?.source_ref
    if (typeof source !== 'string' || !source.startsWith('business:')) return []
    const identity = businessIdentity(source)
    return identity.tag ? [identity] : []
  })
}

function assetIdentities(repository: string, commit: string): BusinessIdentity[] {
  const files = git(repository, 'ls-tree', '-r', '-z', '--name-only', commit, '--', 'agents').split('\0')
  return files.flatMap(file => {
    const match = /^agents\/([a-z0-9-]+)\/(?:variants\/([^/]+)\/)?harness\.yaml$/u.exec(file)
    if (!match || match[2] && !BUSINESS_VARIANT_ID.test(match[2])) return []
    return [{ id: match[1]!, variantId: match[2] }]
  })
}

function resolveVersion(repository: string, { id, variantId, tag }: BusinessIdentity) {
  const revision = versionCommit.test(tag!) ? tag! : 'refs/tags/' + tag
  const commit = git(repository, 'rev-parse', '--verify', revision + '^{commit}')
  git(repository, 'cat-file', '-e', `${commit}:agents/${id}/${variantId ? 'variants/' + variantId + '/' : ''}harness.yaml`)
  return { revision, commit }
}

export function verifyBundledBusinessVersions(data: string, business: string) {
  for (const identity of fixedBusinessVersions(data, 'HEAD')) resolveVersion(business, identity)
}

export function businessSnapshotReferences(repository: string, commit: string, data: string, dataRevision = 'HEAD') {
  const refs = new Map<string, string>(), versions = new Set([commit])
  for (const identity of fixedBusinessVersions(data, dataRevision)) {
    const version = resolveVersion(repository, identity)
    versions.add(version.commit)
    if (version.revision.startsWith('refs/tags/')) refs.set(version.revision, git(repository, 'rev-parse', version.revision))
    else if (version.commit !== commit) refs.set(`refs/hep/versions/${version.commit}`, version.commit)
  }
  for (const identity of assetIdentities(repository, commit)) {
    const latest = git(repository, 'log', '-1', '--format=%H', commit, '--', ...businessGitPathspec(identity))
    const original = readBusinessAssetHistory(repository, identity, latest)
    if (original && original !== commit) refs.set(businessAssetHistoryRef(commit, identity), original)
  }
  for (const descendant of versions) for (const ancestor of versions) {
    if (ancestor !== descendant && isBusinessAncestor(repository, ancestor, descendant)) {
      refs.set(businessAncestorRef(descendant, ancestor), ancestor)
    }
  }
  return [...refs.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([ref, object]): SnapshotReference => ({ ref, object }))
}
