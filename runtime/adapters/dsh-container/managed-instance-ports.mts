import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { instancePortRange } from '../../../packages/host/hep-context/contracts/environment.ts'
import { instanceStateRoot, platformServiceRoot } from '../../../packages/host/hep-context/contracts/paths.ts'
import { redactInstanceText } from '../../../packages/host/hep-context/contracts/redaction.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { observeInstances } from './instance-observation.mts'
import { managedInstanceTargetFromRegistration, ownedComposeRows } from './managed-instance-target.mts'
import { tcpPortAvailable } from './tcp-port-probe.mts'

type Json = Record<string, unknown>
type Target = ReturnType<typeof managedInstanceTargetFromRegistration>
const instanceName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function registeredInstances(registry: InstanceRegistry, root: string) {
  if (registry.postgres) return new Map<string, Json>(Object.entries(registry.list()))
  const all = new Map<string, Json>()
  let candidates
  try { candidates = readdirSync(root, { withFileTypes: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return all
  }
  for (const { name } of candidates.filter(item => item.isDirectory() && instanceName.test(item.name))) {
    try {
      const record = registry.read(join(root, name))
      if (record && !Array.isArray(record) && typeof record === 'object') all.set(name, record)
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error as NodeJS.ErrnoException).code) throw error
    }
  }
  return all
}

function recordedTarget(dataRoot: string, name: string, registration?: Json): Target | undefined {
  if (!registration || !instanceName.test(name)) return
  try { return managedInstanceTargetFromRegistration(dataRoot, name, registration) }
  catch { return undefined }
}

function ownDockerBinding(row: Json, existing?: Target) {
  if (!existing || row.Project !== existing.project) return false
  const container = existing.project === 'dsh-dev-' + existing.name ? existing.name : existing.project + '-dsh'
  return row.name === container && ownedComposeRows([row], existing.file, existing.dataRoot, existing.legacyRoots)
}

function addDockerHostPorts(reserved: Set<number>, bindings: Json) {
  for (const [protocol, values] of Object.entries(bindings)) {
    if (!/^\d+\/tcp$/.test(protocol) || !Array.isArray(values)) continue
    for (const value of values) {
      const hostPort = value?.HostPort
      if (typeof hostPort === 'string' && /^\d+$/.test(hostPort) && validPort(Number(hostPort))) reserved.add(Number(hostPort))
    }
  }
}

function dockerBindings(rows: unknown, existing?: Target) {
  const reserved = new Set<number>()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.Service === 'dsh' && !ownDockerBinding(row, existing)) addDockerHostPorts(reserved, row.port_bindings ?? {})
  }
  return reserved
}

function validPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
}

export async function reservedManagedInstancePorts(programRoot: string, dataRoot: string, name: string) {
  const records = registeredInstances(new InstanceRegistry(programRoot, dataRoot), instanceStateRoot(dataRoot))
  const existing = recordedTarget(dataRoot, name, records.get(name))
  const observed = await observeInstances()
  const ports = dockerBindings(observed.port_bindings, existing)
  for (const [instance, record] of records) if (instance !== name && validPort(record.port)) ports.add(record.port)
  return ports
}

export async function chooseManagedInstancePort(programRoot: string, dataRoot: string, name: string, attempted: number[] = []) {
  let range: [number, number]
  try { range = instancePortRange(programRoot) }
  catch { throw new Error('无法读取实例端口范围，请运行 hep config lint 校验或显式指定端口') }
  const [start, end] = range
  const reserved = await reservedManagedInstancePorts(programRoot, dataRoot, name)
  for (const port of attempted) reserved.add(port)
  for (let port = start; port <= end; port++) if (!reserved.has(port) && await tcpPortAvailable(port, '0.0.0.0')) return port
  throw new Error(`${start}–${end} 没有可用 TCP 端口；请显式指定端口`)
}

if (import.meta.main) {
  try {
    const { action, name, dataRoot, port, attempted = [] } = JSON.parse(readFileSync(0, 'utf8'))
    const program = platformServiceRoot(resolve(import.meta.dirname, '../../..'))
    if (action === 'busy') console.log(JSON.stringify(!await tcpPortAvailable(port, '0.0.0.0')))
    else if (action === 'reserved') console.log(JSON.stringify([...await reservedManagedInstancePorts(program, dataRoot, name)].sort((a, b) => a - b)))
    else if (action === 'choose') console.log(JSON.stringify(await chooseManagedInstancePort(program, dataRoot, name, attempted)))
    else throw new Error('未知的实例端口操作')
  } catch (error) {
    console.error('DSH_INSTANCE_PORT_ERROR:' + redactInstanceText((error as Error).message))
    process.exitCode = 1
  }
}
