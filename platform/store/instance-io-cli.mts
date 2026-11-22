import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadEnvironment } from '../env/config.mts'

try {
  const [command, programArg, dataArg, name, generation] = process.argv.slice(2)
  if (!programArg || !dataArg) throw new Error('参数缺少程序根或数据根')
  const environment = loadEnvironment({ root: resolve(programArg) })
  const enabled = environment.HEP_INSTANCE_PG_ENABLED.value === true
  const dataRoot = resolve(dataArg)
  let value
  if (command === 'authority') value = { enabled }
  else {
    if (!enabled) throw new Error('此工作区尚未启用 PostgreSQL 实例登记')
    const url = environment.HEP_DATABASE_URL_FILE.value
    if (typeof url !== 'string' || !url) throw new Error('缺少实例登记数据库连接文件')
    const { confirmInstanceLifecycle, deleteInstanceRegistration, listInstances, saveInstance } = await import('./instances.mts')
    if (command === 'read' || command === 'list') {
      if (command === 'read' && !name) throw new Error('缺少实例名称')
      const rows = await listInstances(dataRoot, url, command === 'read' ? name : undefined)
      value = command === 'read' ? rows[0]?.payload ?? null : rows.map(row => row.payload)
    } else if (command === 'write') {
      const manifest = JSON.parse(readFileSync(0, 'utf8'))
      value = await saveInstance(dataRoot, url, manifest, generation)
    } else if (command === 'delete') {
      if (!name) throw new Error('缺少实例名称')
      value = await deleteInstanceRegistration(dataRoot, url, name)
    } else if (command === 'confirm') {
      if (!name) throw new Error('缺少实例名称')
      const { status } = JSON.parse(readFileSync(0, 'utf8'))
      await confirmInstanceLifecycle(dataRoot, url, name, status, generation)
      value = { confirmed: true }
    } else {
      throw new Error('未知的实例登记操作')
    }
  }
  process.stdout.write(JSON.stringify(value) + '\n')
} catch (error) {
  const { code: state, constraint } = error as { code?: string; constraint?: string }
  const message = state === '23505' ? '实例名称或端口已被其他登记占用'
    : state && /^(E[A-Z]|[0-9]{2}[A-Z0-9]{3})/.test(state) ? '无法访问 PostgreSQL 实例登记'
      : error instanceof Error ? error.message : '实例登记操作失败'
  process.stderr.write(message + '\n')
  process.exitCode = state === '23505' && constraint === 'instances_active_port' ? 73 : 1
}
