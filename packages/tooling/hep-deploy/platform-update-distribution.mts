import { readFileSync, writeFileSync } from 'node:fs'
import { signPlatformUpdateCatalog } from '../../host/hep-context/contracts/platform-update-catalog.ts'
import { packPlatformUpdate } from './platform-update-pack.mts'

export function packUpdate(releaseRoot: string | undefined, signingKey: string | undefined, out: string | undefined,
  workspace: { programRoot: string; dataRoot: string }) {
  if (!releaseRoot || !signingKey || !out) throw new Error('pack-platform-update 需要 --release-root、--signing-key 和 --out')
  console.log(JSON.stringify(packPlatformUpdate({ releaseRoot, signingKey, out, ...workspace }), null, 2))
  return 0
}

export function signCatalog(input?: string, signingKey?: string, out?: string) {
  if (!input || !signingKey || !out) throw new Error('sign-platform-update-catalog 需要 --input、--signing-key 和 --out')
  const releases = JSON.parse(readFileSync(input, 'utf8'))
  writeFileSync(out, signPlatformUpdateCatalog(releases, readFileSync(signingKey)), { flag: 'wx', mode: 0o644 })
  console.log(out)
  return 0
}
