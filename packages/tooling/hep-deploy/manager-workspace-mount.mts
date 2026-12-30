import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { contract, managerControlGitKey, verifyManagerControlGit } from '../../host/hep-context/contracts/directory-layout.ts'
import { execRuntimeCommand, executablePath } from '../../host/hep-context/contracts/runtime-environment.ts'
import { checkManagerSkillProfile } from './manager-skill-profile.mts'

const rootMount = ['--dev-bind', '/', '/']

/** 原生 Skill 从会话的绝对 cwd 向上查找 Git。保留该路径和子仓 inode。 */
function enclosingGitWorktrees(cwd: string): string[] {
  if (existsSync(join(cwd, '.git'))) return []
  const worktrees: string[] = []
  for (let path = dirname(cwd); path !== dirname(path); path = dirname(path)) {
    if (existsSync(join(path, '.git'))) worktrees.unshift(path)
  }
  return worktrees
}

function mountArguments(root: string): string[] {
  // 在管理进程的命名空间中隐藏外层 .git，其余文件保留原有宿主绑定。
  const args = ['--tmpfs', root]
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === '.git') continue
    const path = join(root, entry.name)
    if (entry.isSymbolicLink()) args.push('--symlink', readlinkSync(path), path)
    else args.push('--bind', path, path)
  }
  args.push('--remount-ro', root)
  return args
}

function bubblewrap(environment: NodeJS.ProcessEnv, cwd = process.cwd()) {
  const directories = (environment.PATH ?? '').split(delimiter).filter(Boolean)
  const path = [...directories, '/usr/bin'].map(directory => resolve(cwd, directory)).join(delimiter)
  try { return executablePath('bwrap', { PATH: path }) }
  catch { throw new Error('管理工作区需要可执行的 bubblewrap（bwrap）建立私有挂载，请先准备目标系统的软件包。') }
}

export function managerWorkspaceMount(cwd: string, environment = process.env) {
  const root = realpathSync(cwd)
  const enclosing = enclosingGitWorktrees(root)
  if (!enclosing.length) return
  return {
    executable: bubblewrap(environment, root),
    args: [...rootMount, ...enclosing.flatMap(mountArguments), '--chdir', root],
    enclosing,
  }
}

export class ManagerExecutionError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

export function launchManager(command: string[], environment = process.env): never {
  if (!command[0]) throw new Error('缺少管理助手的原生启动命令')
  if (environment.DSH_HOME) checkManagerSkillProfile(environment.DSH_HOME)
  const cwd = process.cwd()
  const mount = managerWorkspaceMount(cwd, environment)
  let target = command
  if (mount) {
    const control = mount.enclosing.find(root => join(root, 'manager-workspace') === cwd
      && join(root, contract.repositories.program) === environment.HARNESS_PROGRAM_ROOT)
    const checkout = control ? ['--setenv', managerControlGitKey, verifyManagerControlGit(control)] : []
    target = [mount.executable, ...mount.args, ...checkout, '--', ...command]
  }
  const [executable, ...args] = target
  try {
    return execRuntimeCommand(executable, args, environment)
  } catch (error) {
    throw new ManagerExecutionError(error)
  }
}

/** 安装前目标尚未生成时只探测宿主能力，启动时使用真实工作区的挂载参数。 */
export function verifyManagerWorkspaceMount(cwd?: string, environment = process.env) {
  const mount = cwd ? managerWorkspaceMount(cwd, environment)
    : { executable: bubblewrap(environment), args: [...rootMount, '--tmpfs', '/tmp', '--remount-ro', '/tmp'] }
  if (!mount) return
  const result = spawnSync(mount.executable, [...mount.args, '--', '/bin/true'], { encoding: 'utf8', timeout: 5_000, env: environment })
  if (result.status !== 0) {
    const reason = result.error?.message ?? (result.stderr?.trim() || `退出码 ${result.status ?? '未知'}`)
    throw new Error(`bubblewrap 无法建立管理工作区私有挂载：${reason}`)
  }
}
