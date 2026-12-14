import { createHash } from 'node:crypto'
import { collectEntries } from '../../hep-context/contracts/file-entries.ts'

export function installedHarnessSnapshot(root: string) {
  const entries = collectEntries(root)
  return { entries, sha256: createHash('sha256').update(JSON.stringify(entries)).digest('hex') }
}

export function harnessDigest(root: string): string {
  return installedHarnessSnapshot(root).sha256
}
