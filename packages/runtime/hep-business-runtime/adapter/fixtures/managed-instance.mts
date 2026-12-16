import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { TestContext } from 'node:test'
import { acquireManagedInstanceLock } from '../managed-instance-host-lock.mts'

const platform = resolve(import.meta.dirname, '../../../../tooling/hep-deploy/platform-support')

export async function startupDescriptor(t: TestContext) {
  const release = await acquireManagedInstanceLock(20_000, new AbortController().signal)
  t.after(release)
  return release.descriptor
}

export function installInstanceIoFixture(authority: string, postgresEnabled = false) {
  const config = join(authority, '.hep/state/config'), store = join(authority, 'packages/tooling/hep-deploy/platform-support/store'), cli = join(authority, 'apps/cli')
  mkdirSync(config, { recursive: true })
  mkdirSync(store, { recursive: true })
  mkdirSync(cli, { recursive: true })
  symlinkSync(join(platform, 'plugin'), join(authority, 'packages/tooling/hep-deploy/platform-support/plugin'))
  symlinkSync(resolve(platform, '../node_modules'), join(authority, 'node_modules'))
  for (const file of ['package.json', 'instance-io.mts']) copyFileSync(resolve(platform, '../../../../apps/cli', file), join(cli, file))
  writeFileSync(join(config, 'hep-platform.env'), `HEP_INSTANCE_PG_ENABLED=${postgresEnabled}\n`)
  return store
}

export function installHistoricalInstanceIoFixture(authority: string, script: string) {
  const config = join(authority, '.hep/state/config'), store = join(authority, 'packages/tooling/hep-deploy/platform-support/store')
  mkdirSync(config, { recursive: true })
  mkdirSync(store, { recursive: true })
  writeFileSync(join(config, 'hep-platform.env'), '')
  writeFileSync(join(store, 'instance-io-cli.mts'), script)
}

export function dockerCommands(log: string): string[][] {
  try { return readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}
