import { chownSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { gcDirectory } from '../../../../host/hep-context/contracts/directory-layout.ts'
import { allocateTaskTemporaryDirectory, trackGcDirectory } from '../../../../tooling/hep-deploy/layout/temporary-gc.mts'
import type { StandaloneLaunch } from '../standalone-compose.mts'

const taskTemporaryRoot = 'project-workspace/.tmp'

export function allocateStandaloneTaskTemporary(launch: Pick<StandaloneLaunch, 'root' | 'uid' | 'gid'>, pid?: number) {
  const temporary = allocateTaskTemporaryDirectory(launch.root, taskTemporaryRoot, 'standalone', pid)
  try {
    if (process.geteuid?.() === 0) {
      chownSync(temporary.path, launch.uid, launch.gid)
      chownSync(dirname(temporary.path), launch.uid, launch.gid)
    }
    return temporary
  } catch (error) {
    temporary.close()
    throw error
  }
}

export function trackWebTemporary(launch: StandaloneLaunch, state: 'active' | 'terminal') {
  const directory = launch.taskTemporaryDirectory
  if (directory === undefined) return false
  const path = relative(launch.root, directory)
  if (dirname(path) !== taskTemporaryRoot || join(launch.root, path) !== directory) {
    throw new Error('独立 Web 实例的暂存目录与登记工作区不一致')
  }
  if (!gcDirectory(launch.root, path, 'standalone').path) return false
  trackGcDirectory(launch.root, path, { layout: 'standalone', state, references: [], requireTracked: true })
  return true
}
