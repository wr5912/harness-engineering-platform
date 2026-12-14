import { execFileSync } from 'node:child_process'
import { cpSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { atomicWrite } from '../../../host/hep-assets/contracts/asset-files.ts'
import { managerHomeSource } from '../../../host/hep-context/contracts/manager-home.ts'
import { resolveWorkspaceLocation } from '../../../host/hep-context/contracts/paths.ts'

const local = (path: string) => lstatSync(path, { throwIfNoEntry: false })

export function syncManagerHome(dataRoot: string, home: string, environment: NodeJS.ProcessEnv) {
  const source = managerHomeSource(dataRoot, environment)
  if (resolveWorkspaceLocation(source) === home) return
  if (relative(realpathSync(source), home) !== '.hep/state/home' || resolveWorkspaceLocation(home) !== home) {
    throw new Error('管理助手运行 HOME 未归属到来源仓的 .hep/state/home')
  }
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const authored = execFileSync('git', ['-C', source, 'ls-files', '-z', '--',
    'AGENTS.md', 'docs', 'profiles', 'skills', 'presets', '.credentials.yaml'],
    { encoding: 'utf8', env: environment }).split('\0').filter(Boolean)
  for (const path of authored) {
    const from = join(source, path), to = join(home, path)
    const info = local(from), target = local(to)
    if (!info) continue
    if (!info.isFile() || realpathSync(from) !== from || target && !target.isFile() || resolveWorkspaceLocation(to) !== to) {
      throw new Error(`管理助手来源或运行文件须为实体文件：${path}`)
    }
    // 私有账号在运行 HOME 内由 DSH 管理，来源仓凭据仅用于首次物化。
    if (target && path === '.credentials.yaml') continue
    const bytes = readFileSync(from)
    if (target && readFileSync(to).equals(bytes)) continue
    mkdirSync(dirname(to), { recursive: true })
    atomicWrite(to, bytes, path === '.credentials.yaml' ? 0o600 : info.mode & 0o777)
  }
  // 离线介质预装的依赖在运行 HOME 物化后由原生 Profile 加载。
  for (const path of ['profiles/harness-platform/node_modules', 'skills/reviewing-agent-skills/scripts/node_modules']) {
    const from = join(source, path), to = join(home, path)
    if (!local(to) && local(from)?.isDirectory()) cpSync(from, to, { recursive: true, verbatimSymlinks: true })
  }
}
