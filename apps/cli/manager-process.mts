import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { contract, managerControlGitKey, verifyManagerControlGit } from '../../packages/host/hep-context/contracts/directory-layout.ts'
import { checkManagerSkillProfile } from '../../packages/tooling/hep-deploy/manager-skill-profile.mts'
import { managerWorkspaceMount } from '../../packages/tooling/hep-deploy/manager-workspace-mount.mts'

export function launchManager(command: string[]): never {
  if (process.env.DSH_HOME) checkManagerSkillProfile(process.env.DSH_HOME)
  const cwd = process.cwd()
  const mount = managerWorkspaceMount(cwd)
  let executable = command[0]
  if (mount) {
    const control = mount.enclosing.find(root => join(root, 'manager-workspace') === cwd
      && join(root, contract.repositories.program) === process.env.HARNESS_PROGRAM_ROOT)
    const checkout = control && !existsSync(join(control, contract.repositories.program, '.hep/state/installation.json'))
      ? ['--setenv', managerControlGitKey, verifyManagerControlGit(control)] : []
    command = [mount.executable, ...mount.args, ...checkout, '--', ...command]
    executable = mount.executable
  }
  if (!process.execve) throw new Error('管理启动需要支持 process.execve 的项目 Node.js。')
  return process.execve(executable, command, process.env)
}

if (import.meta.main) {
  launchManager(process.argv.slice(2))
}
