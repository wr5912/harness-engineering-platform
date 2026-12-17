import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { InstanceRegistry, PROGRAM_ROOT, instanceBelongsToWorkspace, instancesRoot, workspaceId } from './evaluation-workspace.mts'
import { digest as sha256, pathInfo as stat, type JsonMap as Fields } from './run-record-files.mts'
import { effectiveNode } from './source-contract.mts'

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

function instanceProject(name: string, repo: string) {
  const id = workspaceId(repo)
  if (!id) return { project: 'dsh-dev-' + name, container: name }
  const prefix = id.toLowerCase() === id ? id : sha256(id).slice(0, 24)
  const project = 'hep-' + prefix + '-' + name
  return { project, container: project + '-dsh' }
}

export function instanceProvenAbsent(name: string, { repo }: { repo: string }) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return false
  try {
    const directory = join(instancesRoot(repo), name)
    if (stat(directory)?.isSymbolicLink() || stat(join(directory, 'instance.json')) || stat(join(directory, 'evaluation-owner.json'))) return false
    const registry = new InstanceRegistry(PROGRAM_ROOT, repo, effectiveNode())
    try { registry.read(directory); return false }
    catch (error) { if (!absent(error)) return false }
    const { project, container } = instanceProject(name, repo)
    const label = `label=com.docker.compose.project=${project}`
    const probes = [
      ['ps', '-aq', '--filter', label],
      ['ps', '-aq', '--filter', `name=^/${container}$`],
      ['network', 'ls', '-q', '--filter', label],
      ['volume', 'ls', '-q', '--filter', label],
    ]
    return probes.every(args => {
      const answer = spawnSync('docker', args, { timeout: 10_000, encoding: 'utf8' })
      return answer.status === 0 && !answer.error && !answer.stdout.trim()
    })
  } catch { return false }
}

export function analysisInstanceId(name: string, repo: string, runDir: string) {
  const directory = join(instancesRoot(repo), name)
  if (stat(directory)?.isSymbolicLink() || stat(join(directory, 'instance.json'))?.isSymbolicLink()) {
    throw new Error('analysis-instance-registration-unsafe')
  }
  let manifest: Fields
  try { manifest = new InstanceRegistry(PROGRAM_ROOT, repo, effectiveNode()).read(directory) }
  catch (error) {
    if (absent(error)) return null
    throw new Error('analysis-instance-registration-unavailable', { cause: error })
  }
  if (!instanceBelongsToWorkspace(repo, manifest) || manifest.name !== name || manifest.mode !== 'verification' ||
    manifest.business_control || !equal(manifest.mounts, { analysis_workspace: realpathSync(runDir) }) ||
    !equal(manifest.mount_modes, { analysis_workspace: 'ro' }) || typeof manifest.instance_id !== 'string' ||
    !/^[a-f0-9]{32}$/.test(manifest.instance_id)) throw new Error('analysis-instance-ownership-unconfirmed')
  return manifest.instance_id as string
}
