import { closeSync, fchmodSync, fchownSync, fstatSync, fsyncSync, linkSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createWorkspaceOperation } from './paths.ts'

type Owner = { uid: number; gid: number }

function preserveOwner(fd: number, owner?: Owner) {
  if (!owner) return
  const staged = fstatSync(fd)
  if (staged.uid !== owner.uid || staged.gid !== owner.gid) fchownSync(fd, owner.uid, owner.gid)
}

export function writeMigrationFile(scratchRoot: string, path: string, payload: string | Buffer, mode = 0o600, create = false,
  beforePublish?: () => void, owner?: Owner) {
  const staging = createWorkspaceOperation(scratchRoot, 'migration-file', dirname(path))
  const temporary = join(staging, 'content')
  try {
    const fd = openSync(temporary, 'wx', owner ? 0o600 : mode)
    try {
      preserveOwner(fd, owner)
      fchmodSync(fd, mode)
      writeFileSync(fd, payload)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    beforePublish?.()
    if (create) linkSync(temporary, path)
    else renameSync(temporary, path)
  } finally { rmSync(staging, { recursive: true, force: true }) }
}
