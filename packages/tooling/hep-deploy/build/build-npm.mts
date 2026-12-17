import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, resolve } from 'node:path'

export function preparedBuildNpm(environment: NodeJS.ProcessEnv = process.env): string {
  const nodeDirectory = dirname(environment.HEP_NODE || process.execPath)
  const directories = new Set([nodeDirectory, ...(environment.PATH ?? '').split(delimiter).filter(Boolean)])
  const probeEnv = { ...environment, PATH: [...directories].join(delimiter) }
  for (const directory of directories) {
    const candidate = resolve(directory, 'npm')
    if (!existsSync(candidate)) continue
    const probe = spawnSync(candidate, ['--version'], { env: probeEnv, encoding: 'utf8', timeout: 15_000 })
    if (probe.status === 0 && /^\d+\.\d+\.\d+/.test(probe.stdout?.trim() ?? '')) return candidate
  }
  throw new Error('当前 Node 运行时缺少 npm；请使用包含 npm 的 Node.js 发行包准备构建工具')
}
