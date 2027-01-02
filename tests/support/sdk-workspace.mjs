import { closeSync, constants, openSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { initializeTestWorkspace, useInstallationFixtureIdentity } from './resilience-program.mts'

export function createSdkWorkspaceLayout(root, { installed = true } = {}) {
  const { program, data, business, home } = initializeTestWorkspace(root, { split: true })
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-fixture-sdk' }))
  if (installed) useInstallationFixtureIdentity(root)
  return { program, data, business, home }
}

export function connectSdkFixtureSocket(path, options = {}) {
  const anchor = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const socket = createConnection({ ...options, path: `/proc/self/fd/${anchor}/${basename(path)}` })
    socket.once('close', () => closeSync(anchor))
    return socket
  } catch (error) {
    closeSync(anchor)
    throw error
  }
}
