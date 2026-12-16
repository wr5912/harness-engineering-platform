import { randomUUID } from 'node:crypto'
import { closeSync, fchmodSync, fchownSync, fstatSync, fsyncSync, linkSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

type Owner = { uid: number; gid: number }

function preserveOwner(fd: number, owner?: Owner) {
  if (!owner) return
  const staged = fstatSync(fd)
  if (staged.uid !== owner.uid || staged.gid !== owner.gid) fchownSync(fd, owner.uid, owner.gid)
}

export function writeMigrationFile(path: string, payload: string | Buffer, mode = 0o600, create = false,
  beforePublish?: () => void, owner?: Owner, stagingDirectory = dirname(path)) {
  const temporary = join(stagingDirectory, basename(path)) + '.' + randomUUID() + '.tmp'
  const fd = openSync(temporary, 'wx', owner ? 0o600 : mode)
  try {
    try {
      preserveOwner(fd, owner)
      fchmodSync(fd, mode)
      writeFileSync(fd, payload)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    beforePublish?.()
    if (create) linkSync(temporary, path)
    else renameSync(temporary, path)
  } finally { rmSync(temporary, { force: true }) }
}
