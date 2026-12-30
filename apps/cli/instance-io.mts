import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { requireInstalledPostgresConfiguration } from '@harness-engineering-platform/hep-context/environment'
import { loadProgramInstanceBackend } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'

const installedProgram = fileURLToPath(new URL('../..', import.meta.url))

async function persistRegistration(command: 'write' | 'create', dataRoot: string, url: string, name?: string, generation?: string) {
  const creating = command === 'create'
  if (creating && (!name || generation !== undefined)) throw new Error('首次登记需要实例名称且不能指定运行代次')
  const registry = await loadProgramInstanceBackend(installedProgram, 'registry', { requireDeclaredEntry: creating })
  const manifest = JSON.parse(readFileSync(0, 'utf8'))
  if (!creating) return registry.saveInstance(dataRoot, url, manifest, generation)
  if (manifest?.name !== name) throw new Error('实例名称与登记内容不一致')
  return registry.createInstance(dataRoot, url, manifest)
}

async function replaceSdkRegistration(dataRoot: string, url: string, name?: string, generation?: string) {
  if (!name || generation !== undefined) throw new Error('SDK 改绑需要实例名称且不能额外指定运行代次')
  const { replaceSdkInstance } = await loadProgramInstanceBackend(installedProgram, 'registry', { requireDeclaredEntry: true })
  const { expected, replacement } = JSON.parse(readFileSync(0, 'utf8')) ?? {}
  return replaceSdkInstance(dataRoot, url, name, expected, replacement)
}

async function registrationOperation(command: string, dataRoot: string, url: string, name?: string, generation?: string) {
  switch (command) {
    case 'read':
    case 'list': {
      if (command === 'read' && !name) throw new Error('缺少实例名称')
      const { listInstances } = await loadProgramInstanceBackend(installedProgram, 'database')
      const rows = await listInstances(dataRoot, url, command === 'read' ? name : undefined)
      return command === 'read' ? rows[0]?.payload ?? null : rows.map(row => row.payload)
    }
    case 'write':
    case 'create': return persistRegistration(command, dataRoot, url, name, generation)
    case 'record-evaluation-asset-load': {
      if (!name) throw new Error('缺少实例名称')
      const { recordEvaluationAssetLoad } = await loadProgramInstanceBackend(installedProgram, 'registry', { requireDeclaredEntry: true })
      const { instanceId, receipt } = JSON.parse(readFileSync(0, 'utf8'))
      await recordEvaluationAssetLoad(dataRoot, url, name, instanceId, receipt, generation)
      return { recorded: true }
    }
    case 'replace-sdk': return replaceSdkRegistration(dataRoot, url, name, generation)
    case 'delete':
    case 'finish-delete': {
      if (!name) throw new Error('缺少实例名称')
      const alreadyCommitted = command === 'finish-delete'
      const { deleteInstanceRegistration } = await loadProgramInstanceBackend(installedProgram, 'registry', { requireDeclaredEntry: alreadyCommitted })
      return deleteInstanceRegistration(dataRoot, url, name, { alreadyCommitted })
    }
    case 'confirm': {
      if (!name) throw new Error('缺少实例名称')
      const { confirmInstanceLifecycle } = await loadProgramInstanceBackend(installedProgram, 'registry')
      const { status } = JSON.parse(readFileSync(0, 'utf8'))
      await confirmInstanceLifecycle(dataRoot, url, name, status, generation)
      return { confirmed: true }
    }
    default: throw new Error('未知的实例登记操作')
  }
}

function reportInstanceIOFailure(error: unknown) {
  const { code: state, constraint } = error as { code?: string; constraint?: string }
  const message = state === '23505' ? '实例名称或端口已被其他登记占用'
    : state && /^(E[A-Z]|[0-9]{2}[A-Z0-9]{3})/.test(state) ? '无法访问 PostgreSQL 实例登记'
      : error instanceof Error ? error.message : '实例登记操作失败'
  process.stderr.write(message + '\n')
  process.exitCode = state === '23505' && constraint === 'instances_active_port' ? 73 : 1
}

export async function runInstanceIO([command, programArg, dataArg, name, generation] = process.argv.slice(2)) {
  try {
    if (!programArg || !dataArg) throw new Error('参数缺少程序根或数据根')
    const environment = requireInstalledPostgresConfiguration(resolve(programArg))
    const enabled = environment.HEP_INSTANCE_PG_ENABLED.value === true
    const dataRoot = resolve(dataArg)
    let value
    if (command === 'authority') value = { enabled }
    else {
      if (!enabled) throw new Error('此工作区尚未启用 PostgreSQL 实例登记')
      const url = environment.HEP_DATABASE_URL_FILE.value
      if (typeof url !== 'string' || !url) throw new Error('缺少实例登记数据库连接文件')
      value = await registrationOperation(command, dataRoot, url, name, generation)
    }
    process.stdout.write(JSON.stringify(value) + '\n')
  } catch (error) {
    reportInstanceIOFailure(error)
  }
}

if (import.meta.main) await runInstanceIO()
