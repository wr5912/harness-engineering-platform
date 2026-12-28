import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const source = resolve(import.meta.dirname, '../../../..')

export function installPathsCliFixture(program: string) {
  for (const path of ['apps/cli/paths.mts', 'packages/host/hep-context/contracts/paths.ts']) {
    const target = join(program, path)
    if (existsSync(target)) continue
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(source, path), target)
  }
  const manifest = join(program, 'apps/cli/package.json')
  const metadata = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : {}
  if (metadata.exports?.['./paths'] === './paths.mts') return
  metadata.exports = { ...metadata.exports, './paths': './paths.mts' }
  writeFileSync(manifest, JSON.stringify(metadata))
}
