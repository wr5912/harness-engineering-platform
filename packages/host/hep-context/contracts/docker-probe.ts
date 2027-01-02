import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { workspaceIdentity } from './workspace.ts'

export const dockerProbeComponent = 'probe'

export function runDockerProbe(dataRoot: string, args: string[], run: (args: string[]) => string, env?: NodeJS.ProcessEnv): string {
  const name = 'hep-probe-' + randomUUID()
  const labels = [
    'io.hep.workspace=' + workspaceIdentity(dataRoot).id,
    'io.hep.component=' + dockerProbeComponent,
    'io.hep.retention=ephemeral',
  ]
  try {
    return run(['run', '--rm', '--name', name, ...labels.flatMap(label => ['--label', label]), ...args])
  } catch (error) {
    // Docker 可能已经创建容器，客户端超时后 --rm 只在容器退出时生效。
    const options = { env, encoding: 'utf8', timeout: 10_000 } as const
    const found = spawnSync('docker', ['container', 'ls', '--all', '--quiet', '--no-trunc',
      '--filter', 'name=^/' + name + '$', ...labels.flatMap(label => ['--filter', 'label=' + label])], options)
    const id = found.stdout?.trim()
    const cleanup = id && /^[a-f0-9]{64}$/.test(id)
      ? spawnSync('docker', ['container', 'rm', '--force', '--volumes', id], options)
      : undefined
    if (found.status !== 0 || (id && cleanup?.status !== 0)) {
      console.warn('Docker 探针容器未能立即清理，可由工作区 GC 回收：' + name)
    }
    throw error
  }
}
