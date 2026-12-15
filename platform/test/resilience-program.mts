import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspaceLocalPath } from '../paths.mts'

const source = fileURLToPath(new URL('../../', import.meta.url))
// 离线 prepare 内部的镜像同步有 120 秒预算，测试的准备阶段要等到实际回执。
export const offlinePrepareTimeoutMs = 150_000

export function prepareResilienceProgram(program: string, sourceRoot = source) {
  function project(directory: string, copy: string[], child?: string) {
    mkdirSync(join(program, directory), { recursive: true })
    for (const name of readdirSync(join(sourceRoot, directory))) {
      if (name === child) continue
      const path = join(sourceRoot, directory, name)
      const target = join(program, directory, name)
      if (copy.includes(name)) copyFileSync(path, target)
      else symlinkSync(path, target)
    }
  }
  // 入口按自身路径定位程序配置。私有程序根隔离正式配置，仅复用源码和已构建制品。
  project('platform', ['hep.mts', 'lifecycle.mts', 'dsh-platform-internal.py'], 'deploy')
  project('platform/deploy', ['cli.mts'])
  project('plugins', [])
  project('runtime', [], 'adapters')
  project('runtime/adapters', [], 'dsh-container')
  const adapter = 'runtime/adapters/dsh-container'
  // 容器以此目录作为挂载闭包，Node CLI 也按入口自身的位置执行。
  cpSync(join(sourceRoot, adapter), join(program, adapter), { recursive: true, force: false, errorOnExist: true })
  const prepared = workspaceLocalPath(sourceRoot, 'deploy-platform-assets')
  if (existsSync(prepared)) {
    const target = workspaceLocalPath(program, 'deploy-platform-assets')
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(prepared, target)
  }
}
