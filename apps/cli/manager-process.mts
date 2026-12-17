import { existsSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { contract, managerControlGitKey, verifyManagerControlGit } from '../../packages/host/hep-context/contracts/directory-layout.ts'
import { checkManagerSkillProfile } from '../../packages/tooling/hep-deploy/manager-skill-profile.mts'

/** 原生 Skill 使用会话 header 的绝对 cwd 向上查找 .git。保留该路径及子仓 inode。 */
export function enclosingGitWorktrees(cwd: string): string[] {
  const root = realpathSync(cwd)
  if (existsSync(join(root, '.git'))) return []
  const worktrees: string[] = []
  for (let path = dirname(root); path !== dirname(path); path = dirname(path)) {
    if (existsSync(join(path, '.git'))) worktrees.unshift(path)
  }
  return worktrees
}

function mountArguments(root: string): string[] {
  // 仅在管理进程的命名空间重建外层目录。文件、业务子仓及其 Git 管理目录仍取自宿主。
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

export function launchManager(command: string[]): never {
  if (process.env.DSH_HOME) checkManagerSkillProfile(process.env.DSH_HOME)
  const cwd = process.cwd()
  const enclosing = enclosingGitWorktrees(cwd)
  let executable = command[0]
  if (enclosing.length) {
    const wrapper = [...(process.env.PATH ?? '').split(':').filter(Boolean).map(path => join(path, 'bwrap')), '/usr/bin/bwrap']
      .find(path => statSync(path, { throwIfNoEntry: false })?.isFile())
    if (!wrapper) throw new Error('当前管理工作区位于外层 Git 检出内，需要 bubblewrap 建立保留原路径的私有挂载。')
    const control = enclosing.find(root => join(root, 'manager-workspace') === cwd
      && join(root, contract.repositories.program) === process.env.HARNESS_PROGRAM_ROOT)
    const checkout = control && !existsSync(join(control, contract.repositories.program, '.hep/state/installation.json'))
      ? ['--setenv', managerControlGitKey, verifyManagerControlGit(control)] : []
    command = [wrapper, '--dev-bind', '/', '/', ...enclosing.flatMap(mountArguments), ...checkout, '--chdir', cwd, '--', ...command]
    executable = wrapper
  }
  if (!process.execve) throw new Error('管理启动需要支持 process.execve 的项目 Node.js。')
  return process.execve(executable, command, process.env)
}

if (import.meta.main) {
  launchManager(process.argv.slice(2))
}
