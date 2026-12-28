import { constants, accessSync, lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { splitWorkspaceForData, workspaceDirectoryLayout } from '@harness-engineering-platform/hep-context/directory-layout'
import { managerTasksRoot, taskFiles } from '@harness-engineering-platform/hep-context/manager-task-files'
import { managerHome } from '@harness-engineering-platform/hep-context/manager-home'
import { assistantWorkspaceScope } from '@harness-engineering-platform/hep-context/workspace'

const bubblewrap = '/usr/bin/bwrap'
const workerNode = '/dsh-runtime/node'
const workerDaemon = '/dsh-runtime/daemon.js'
const workerRipgrep = '/dsh-runtime/rg'
const workerHome = '/dsh-runtime/home'

function contains(root: string, path: string) {
  const suffix = relative(root, path)
  return suffix !== '..' && !suffix.startsWith('../') && !isAbsolute(suffix)
}

function physicalPath(path: string, kind: 'directory' | 'file') {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!(kind === 'directory' ? stat?.isDirectory() : stat?.isFile()) || realpathSync(path) !== path) {
    throw new Error(`管理会话隔离要求真实${kind === 'directory' ? '目录' : '文件'}：${path}`)
  }
  return path
}

function repositoryMounts(path: string) {
  const args = ['--bind', path, path]
  const metadata = join(path, '.git')
  const stat = lstatSync(metadata, { throwIfNoEntry: false })
  if (!stat) return ['--ro-bind', path, path]
  if (!stat.isDirectory()) {
    const marker = physicalPath(metadata, 'file')
    return [...args, '--ro-bind', marker, marker]
  }
  physicalPath(metadata, 'directory')
  args.push('--bind', metadata, metadata)
  // 索引和引用由共享工作树保存，宿主 Git 的配置和钩子由运维维护。
  for (const [name, kind] of [['config', 'file'], ['config.worktree', 'file'], ['hooks', 'directory'], ['info', 'directory']] as const) {
    const entry = join(metadata, name)
    if (lstatSync(entry, { throwIfNoEntry: false })) {
      const source = physicalPath(entry, kind)
      args.push('--ro-bind', source, source)
    }
  }
  return args
}

function managementResourceMounts(home: string) {
  const args = ['--dir', workerHome]
  for (const [name, kind] of [['skills', 'directory'], ['AGENTS.md', 'file']] as const) {
    const source = join(home, name)
    if (lstatSync(source, { throwIfNoEntry: false })) {
      args.push('--ro-bind', physicalPath(source, kind), join(workerHome, '.dsh', name))
    }
  }
  return args
}

export function managementExecutionSandbox(dataRoot: string, node: string, daemon: string, ripgrep: string) {
  const layout = splitWorkspaceForData(dataRoot)
  if (!layout) return undefined
  const manager = layout.manager
  const scope = assistantWorkspaceScope(dataRoot)
  if (scope.manager_workspace_root !== manager || scope.roots.business_agents !== layout.business) {
    throw new Error('管理会话的工作区与分离布局不一致')
  }
  const marker = physicalPath(join(manager, '.manager-workspace'), 'file')
  const repositories = [physicalPath(layout.business, 'directory')]
  const declared = workspaceDirectoryLayout(layout.root).repositories
  if ('businessPlugins' in declared && typeof declared.businessPlugins === 'string') {
    repositories.push(physicalPath(join(layout.root, declared.businessPlugins), 'directory'))
  }
  accessSync(bubblewrap, constants.X_OK)
  const resources = managementResourceMounts(managerHome(dataRoot))
  const runtime = [realpathSync(node), realpathSync(daemon), realpathSync(ripgrep)]
  const temporaryRoot = physicalPath(managerTasksRoot(dataRoot, true)!, 'directory')
  const roots = [...repositories, temporaryRoot]
  const cwdAllowed = (cwd: string) => cwd === manager || roots.some(root => contains(root, cwd))
  const pathAllowed = (path: string) => path === marker || cwdAllowed(path)

  function command(cwd: string, argv: readonly string[], task?: { tmp: string; out: string }, terminalType?: string) {
    if (!cwdAllowed(cwd)) throw new Error('当前目录不在管理工作区内')
    const environment = terminalType === undefined ? ['--new-session'] : ['--setenv', 'TERM', terminalType]
    // 工作区位于 /tmp 下时保留其绝对路径，通过 TMPDIR 使用实际任务目录。
    const temporaryAlias = task && !contains('/tmp', manager) ? ['--bind', task.tmp, '/tmp'] : ['--dir', '/tmp']
    return { executable: bubblewrap, args: [
      '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts',
      '--die-with-parent', '--cap-drop', 'ALL', '--clearenv', ...environment,
      '--proc', '/proc', '--dev', '/dev',
      '--ro-bind', '/usr/bin', '/usr/bin', '--ro-bind', '/usr/lib', '/usr/lib',
      '--ro-bind-try', '/usr/lib64', '/usr/lib64', '--ro-bind-try', '/usr/share/git-core', '/usr/share/git-core',
      '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--ro-bind', runtime[0], workerNode, '--ro-bind', runtime[1], workerDaemon,
      '--ro-bind', runtime[2], workerRipgrep, ...resources,
      '--ro-bind', marker, marker, ...repositories.flatMap(repositoryMounts),
      '--ro-bind', temporaryRoot, temporaryRoot,
      ...(task ? ['--bind', task.tmp, task.tmp, '--bind', task.out, task.out] : []), ...temporaryAlias,
      '--setenv', 'PATH', '/dsh-runtime:/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
      '--setenv', 'HOME', workerHome, '--setenv', 'TMPDIR', task?.tmp ?? '/tmp',
      '--setenv', 'XDG_CACHE_HOME', task?.tmp ?? '/tmp', '--setenv', 'GIT_CONFIG_NOSYSTEM', '1',
      '--setenv', 'GIT_CONFIG_GLOBAL', '/dev/null', '--setenv', 'GIT_TERMINAL_PROMPT', '0',
      '--remount-ro', '/', '--chdir', cwd, '--', ...argv,
    ] }
  }

  const daemonCommand = [workerNode, workerDaemon, 'serve', '--stdio', '--ripgrep', workerRipgrep]

  return {
    root: manager, pathAllowed, ripgrepHostPath: runtime[2], ripgrep: workerRipgrep,
    files: () => command(manager, daemonCommand),
    search: (cwd: string, argv: readonly string[]) => command(resolve(cwd), argv),
    terminal(cwd: string, argv: readonly string[], terminalType: string) {
      const task = taskFiles('open', { dataRoot })
      function complete() { taskFiles('close', { dataRoot, taskId: task.task_id }) }
      try { return { ...command(resolve(cwd), argv, task, terminalType), complete } }
      catch (error) { complete(); throw error }
    },
    open(cwd: string | undefined, taskId?: string) {
      if (!cwd || !cwdAllowed(cwd)) {
        throw new Error('管理会话的工作目录未获隔离执行授权，请从当前管理工作区新建会话')
      }
      const task = taskFiles('open', { dataRoot, taskId })
      return { ...command(cwd, daemonCommand, task), taskId: task.task_id, cwd }
    },
  }
}
