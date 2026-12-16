import { readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { instanceStateRoot } from '../../../packages/host/hep-context/contracts/paths.ts'
import { redactInstanceText } from '../../../packages/host/hep-context/contracts/redaction.ts'
import { InstanceRegistry, instanceBelongsToWorkspace, workspaceDescriptor } from './evaluation-workspace.mts'
import { observeInstances } from './instance-observation.mts'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'
import { applyManagedAssetStatuses, unknownAssetStatus, type AssetCandidate } from './managed-instance-ps-assets.mts'
import { managedInstancePsEntry } from './managed-instance-ps-entry.mts'

type RecordValue = Record<string, any>
type Options = { dataRoot: string; all: boolean; lifecycleOnly: boolean; name?: string }
type Registration = { name: string; payload?: RecordValue }
type ReportContext = { options: Options; root: string; postgres: boolean; observation: Awaited<ReturnType<typeof observeInstances>>;
  descriptor: ReturnType<typeof workspaceDescriptor>; pending: AssetCandidate[] }
class InvalidRegistration extends Error {}
const program = resolve(import.meta.dirname, '../../..')
const help = '用法：hep instance [--repo 数据根] ps [-a|--all] [--name 实例] [--lifecycle-only]'
const instanceName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function isFile(path: string) {
  try { return statSync(path, { throwIfNoEntry: false })?.isFile() === true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return false
    throw error
  }
}

function registrationEntries(root: string, registry: InstanceRegistry, postgres: boolean, name?: string): Registration[] {
  if (!postgres && !statSync(root, { throwIfNoEntry: false })?.isDirectory()) return []
  if (name !== undefined) {
    if (!instanceName.test(name)) throw new Error('实例名必须使用小写 kebab-case')
    return [{ name }]
  }
  if (postgres) return Object.entries(registry.list()).map(([name, payload]) => ({ name, payload }))
  return readdirSync(root).sort().filter(name => isFile(join(root, name, 'instance.json'))).map(name => ({ name }))
}

function readRegistration(root: string, registry: InstanceRegistry, input: Registration) {
  if (!instanceName.test(input.name)) throw new InvalidRegistration('实例名必须使用小写 kebab-case')
  const manifest = input.payload === undefined ? registry.read(join(root, input.name)) : input.payload
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new InvalidRegistration('状态文件根必须是 JSON 对象')
  return manifest
}

function ownedRegistration(root: string, registry: InstanceRegistry, input: Registration, options: Options, postgres: boolean) {
  try {
    const manifest = readRegistration(root, registry, input)
    if (!instanceBelongsToWorkspace(options.dataRoot, manifest) || manifest.name && manifest.name !== input.name) return { unowned: 0 }
    return { unowned: 0, manifest }
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    if (postgres && input.payload === undefined && !missing && !(error instanceof InvalidRegistration)) throw error
    return { unowned: options.name === undefined || !missing ? 1 : 0 }
  }
}

function reportRow(name: string, manifest: RecordValue, context: ReportContext): RecordValue | undefined {
  const { root, options, postgres, observation, descriptor, pending } = context
  const directory = join(root, name)
  try {
    const entry: RecordValue = managedInstancePsEntry(directory, options.dataRoot, manifest, observation, descriptor)
    const deleting = isFile(join(root, '.deleting-' + name + '.json'))
    if (deleting) return options.all ? entry : undefined
    if (!options.all && entry.state !== 'running') return
    if (!options.lifecycleOnly) {
      entry.asset_status = unknownAssetStatus(manifest)
      if (entry.state === 'running' && manifest.asset_load?.verification === 'runtime-observer') {
        pending.push({ entry, manifest, directory, generation: observation.generations?.[manifest.container_name || name] })
      }
    } else if (postgres && manifest.route_ready === true && entry.state === 'running') {
      entry.provider_rebind_available = true
    }
    return entry
  } catch (error) {
    if (options.all) return { name, state_dir: directory, state: 'unknown', ps_query: 'unknown',
      error: redactInstanceText(`${(error as Error).name}: ${(error as Error).message}`) }
  }
}

export async function managedInstancePs(options: Options, signal: AbortSignal) {
  const { dataRoot, name } = options
  const root = instanceStateRoot(dataRoot)
  const registry = new InstanceRegistry(program, dataRoot)
  const postgres = registry.postgres
  const registrations = registrationEntries(root, registry, postgres, name)
  const instances: RecordValue[] = []
  const result = { schema_version: '1.0', instances, unowned_record_count: 0 }
  if (!registrations.length) return result
  const observation = await observeInstances(signal)
  const descriptor = workspaceDescriptor(dataRoot)
  const pending: AssetCandidate[] = []
  const context = { options, root, postgres, observation, descriptor, pending }
  for (const input of registrations) {
    signal.throwIfAborted()
    const { unowned, manifest } = ownedRegistration(root, registry, input, options, postgres)
    result.unowned_record_count += unowned
    if (!manifest) continue
    const entry = reportRow(input.name, manifest, context)
    if (entry) instances.push(entry)
  }
  await applyManagedAssetStatuses(dataRoot, pending, signal)
  return result
}

function psArguments(argv: string[]) {
  const { repo, args } = managedInstanceCommandArgs(argv, 'ps', help)
  if (args.includes('-h') || args.includes('--help')) return null
  const { values } = parseArgs({ args, options: {
    all: { type: 'boolean', short: 'a' }, name: { type: 'string' }, 'lifecycle-only': { type: 'boolean' },
  } })
  return { repo, all: Boolean(values.all), name: values.name, lifecycleOnly: Boolean(values['lifecycle-only']) }
}

function sortedJson(value: unknown) {
  return JSON.stringify(value, (_key, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry, 2)
}

if (import.meta.main) await runManagedInstanceCli({
  help,
  parse: psArguments,
  execute: async (dataRoot, options, signal) => sortedJson(await managedInstancePs({ ...options, dataRoot }, signal)),
})
