import { closeSync, constants, mkdirSync, openSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { contract } from '../../packages/host/hep-context/contracts/directory-layout.ts'

export function createSdkWorkspaceLayout(root) {
  for (const path of Object.values(contract.repositories)) mkdirSync(join(root, path), { recursive: true })
  writeFileSync(join(root, 'manager-workspace/.manager-workspace'), '')
  const program = join(root, contract.repositories.program)
  const data = join(root, contract.repositories.data)
  const state = join(program, '.hep/state'), commit = 'a'.repeat(40), origin = 'file:///sdk-fixture'
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, 'installation.json'), JSON.stringify({ schemaVersion: 1, package: { commit }, data: { commit },
    source: { programOrigin: origin, dataOrigin: origin }, workspace: { repositories: [
      { name: 'control', path: '.', commit, origin },
      { name: 'manager-home', path: contract.repositories.managerHome, commit, origin },
      { name: 'business', path: contract.repositories.business, commit, origin },
    ] } }))
  return { program, data }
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
