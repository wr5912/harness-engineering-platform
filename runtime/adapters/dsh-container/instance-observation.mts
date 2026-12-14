/** 一次观察 Docker 容器与卷；CLI 和平台共用同一份实时结果。 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { composeProcessEnvironment } from '../../../packages/host/hep-context/contracts/docker-process-environment.ts'

const execute = promisify(execFile)

function parseDockerRow(line: string) {
  try {
    const row = JSON.parse(line)
    return row && typeof row === 'object' && !Array.isArray(row) ? row : undefined
  } catch { return undefined }
}

async function listing(args: string[], signal: AbortSignal, partial = false) {
  let stdout: string
  try {
    ;({ stdout } = await execute('docker', args, { timeout: 8000, maxBuffer: 8 * 1024 * 1024, env: composeProcessEnvironment(), signal }))
  } catch (error) {
    // inspect 对部分已删除对象退出非零时，stdout 仍包含其他对象的真实观察。
    if (!partial || typeof (error as any).stdout !== 'string' || !(error as any).stdout.trim()) return null
    stdout = (error as any).stdout
  }
  const rows: any[] = []
  for (const line of stdout.split('\n').filter(line => line.trim())) {
    const row = parseDockerRow(line)
    if (row) rows.push(row)
    else if (!partial) return null
  }
  return rows
}
export async function observeInstances(signal = AbortSignal.timeout(20_000)) {
  const [containers, volumes] = await Promise.all([
    listing(['ps', '--all', '--format', '{"ID":{{json .ID}},"Name":{{json .Names}},"Service":{{json (.Label "com.docker.compose.service")}},"Project":{{json (.Label "com.docker.compose.project")}},"State":{{json .State}},"Status":{{json .Status}},"ConfigFiles":{{json (.Label "com.docker.compose.project.config_files")}},"WorkingDir":{{json (.Label "com.docker.compose.project.working_dir")}}}'], signal),
    listing(['volume', 'ls', '--format', '{"name":{{json .Name}},"project":{{json (.Label "com.docker.compose.project")}},"volume":{{json (.Label "com.docker.compose.volume")}}}'], signal),
  ])
  const projects: Record<string, unknown[]> = Object.create(null)
  for (const container of containers ?? []) {
    if (container.Project) (projects[container.Project] ??= []).push(container)
  }
  const homes: Record<string, string> = Object.create(null)
  for (const volume of volumes ?? []) {
    if (volume.project && volume.volume === `${volume.project}-home`) homes[volume.project] ??= volume.name
  }
  const services = containers?.filter(item => item.Service === 'dsh')
  const inspectRows = services?.length ? await listing(['inspect', '--format',
    '{"name":{{json .Name}},"id":{{json .Id}},"started_at":{{json .State.StartedAt}},"running":{{json .State.Running}},"port_bindings":{{json .HostConfig.PortBindings}}}',
    ...services.map(item => item.ID)], signal, true) : []
  const inspected = inspectRows?.filter(item => typeof item.name === 'string') ?? null
  const generations = Object.fromEntries((inspected ?? []).map(({ name, port_bindings, ...generation }) => [name.replace(/^\//, ''), generation]))
  const servicesByName = new Map(services?.map(service => [service.Name, service]))
  const portBindings = containers === null || inspected === null ? null : (inspected ?? []).map(({ name, port_bindings }) => ({
    ...servicesByName.get(name.replace(/^\//, '')), name: name.replace(/^\//, ''), port_bindings,
  }))
  return { projects: containers === null ? null : projects, homes: volumes === null ? null : homes,
    generations: inspected === null ? null : generations, port_bindings: portBindings }
}

if (import.meta.main) process.stdout.write(JSON.stringify(await observeInstances()))
