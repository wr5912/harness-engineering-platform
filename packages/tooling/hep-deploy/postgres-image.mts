import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { bundlePaths } from './bundle-layout.mts'
import { run } from './fsutil.mts'
import { inspectImageArchive, saveImage } from './image.mts'
import type { Arch, ImageEntry } from './manifest.mts'

export function copyPostgresImage(staging: string, arch: Arch, assets: string): ImageEntry | undefined {
  const program = join(staging, bundlePaths.program)
  const locks = [
    join(program, 'packages/tooling/hep-deploy/postgres-image.lock.json'),
    join(program, 'packages/tooling/hep-deploy/platform-support/store/postgres-image.lock.json'),
  ].filter(existsSync)
  if (locks.length > 1) throw new Error('同一程序快照只能包含一个 PostgreSQL 镜像来源锁')
  const [lockPath] = locks
  if (!lockPath) return
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  const id: unknown = lock.variants?.[arch]
  if (lock.image !== 'docker.io/library/postgres' || lock.tag !== '17-alpine'
    || typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error('PostgreSQL 镜像来源锁无效')
  const tag = 'hep-postgres:17-alpine-' + arch
  const archive = bundlePaths.images + '/postgres-17-alpine-' + arch + '.tar'
  const target = join(staging, archive)
  const prepared = join(assets, 'postgres-image.tar')
  mkdirSync(dirname(target), { recursive: true })
  if (existsSync(prepared)) {
    const info = inspectImageArchive(prepared, tag)
    if (info.id !== id || info.arch !== arch) throw new Error('预置 PostgreSQL 镜像归档与架构来源锁不一致')
    copyFileSync(prepared, target)
  } else {
    const source = lock.image + '@' + id
    try { run('docker', ['image', 'tag', source, tag]) }
    catch { throw new Error('缺少已锁定的 PostgreSQL 离线镜像，请准备 ' + source + '（linux/' + arch + '）') }
    const info = saveImage(tag, target)
    if (info.id !== id || info.arch !== arch) throw new Error('Docker PostgreSQL 镜像与架构来源锁不一致')
  }
  return { tag, id, arch, archive }
}
