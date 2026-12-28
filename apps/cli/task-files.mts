import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { taskFiles } from '../../packages/host/hep-context/contracts/manager-task-files.ts'
import { defaultAssetRoot, defaultProgramRoot } from '../../packages/host/hep-context/contracts/paths.ts'

async function managerTasksIdle(dataRoot: string) {
  const { managedState, ownsPort } = await import('../../packages/tooling/hep-deploy/platform-lifecycle.mts')
  const { readUpdateActivity } = await import('../../packages/tooling/hep-deploy/update-activity.mts')
  const { installationLockRoot } = await import('../../packages/tooling/hep-deploy/installation-lock.mts')
  const { workspaceIdentity } = await import('../../packages/host/hep-context/contracts/workspace.ts')
  const programRoot = defaultProgramRoot()
  const installation = installationLockRoot(programRoot, dataRoot)
  const updating = () => ['.update-lock', '.installation-operation.json'].some(suffix => existsSync(installation + suffix))
  if (updating()) return false
  const state = managedState(dataRoot, programRoot)
  if (!state || !ownsPort(state.pid, state.host, state.port)) throw new Error('无法核对在线管理平台')
  const activity = await readUpdateActivity({ programRoot, dataRoot }, state, workspaceIdentity(dataRoot).id)
  const current = managedState(dataRoot, programRoot)
  return current?.pid === state.pid && current.birth === state.birth && activity.length === 0 && !updating() ? state.pid : false
}

type TaskOptions = { 'data-root'?: string; 'task-id'?: string; state?: string; 'retain-reason'?: string; apply?: boolean }

async function runCommand(action: string, values: TaskOptions) {
  if (values['data-root'] !== undefined && !isAbsolute(values['data-root'])) throw new Error('--data-root 须为绝对路径')
  const dataRoot = resolve(values['data-root'] ?? defaultAssetRoot())
  if (action === 'prune') {
    if (['task-id', 'state', 'retain-reason'].some(key => Object.hasOwn(values, key))) throw new Error('prune 按整个管理任务目录盘点')
    const { pruneManagerTasks } = await import('../../packages/host/hep-context/contracts/manager-task-retention.ts')
    return pruneManagerTasks({ dataRoot, apply: values.apply, checkIdle: managerTasksIdle })
  }
  if (values.apply) throw new Error('--apply 仅用于 prune')
  if (action !== 'open' && action !== 'inspect' && action !== 'close') throw new Error('未知的任务文件操作')
  return taskFiles(action, { dataRoot, taskId: values['task-id'], state: values.state, retainReason: values['retain-reason'] })
}

async function main(argv: string[]) {
  const json = argv.includes('--json')
  try {
    const { values, positionals: [action, ...extra] } = parseArgs({ args: argv, allowPositionals: true, options: {
      'data-root': { type: 'string' }, 'task-id': { type: 'string' }, state: { type: 'string' }, 'retain-reason': { type: 'string' },
      apply: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean' },
    } })
    if (values.help || action === undefined) {
      console.log('用法：hep data task-files open|inspect|close [--data-root PATH] [--task-id UUID] [--state completed|paused|failed|unknown] [--retain-reason TEXT] [--json]')
      console.log('      hep data task-files prune [--data-root PATH] [--apply] [--json]')
      return
    }
    if (extra.length) throw new Error('未知的任务文件操作')
    const receipt = await runCommand(action, values)
    console.log(JSON.stringify(receipt, null, 2))
    if (receipt.status === 'partial') process.exitCode = 1
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (json) console.log(JSON.stringify({ schema_version: 1, status: 'failed', error: { message } }))
    else console.error(`hep data task-files: ${message}`)
    process.exitCode = 1
  }
}

if (import.meta.main) await main(process.argv.slice(2))
