import { lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { userInfo } from 'node:os'
import { createInterface } from 'node:readline/promises'
import { isDeepStrictEqual } from 'node:util'
import { acquireManagedInstanceLock } from '../../runtime/hep-business-runtime/adapter/managed-instance-host-lock.mts'
import { managedInstanceTargetFromRegistration } from '../../runtime/hep-business-runtime/adapter/managed-instance-target.mts'
import { atomicWrite, dataPath } from '../../host/hep-assets/contracts/asset-files.ts'
import { readBusinessIdentity } from '../../host/hep-assets/contracts/business-identity.ts'
import { readMountEntries, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { listInstanceRegistrations, postgresInstanceRegistry } from '../../host/hep-persistence-postgres/contracts/instance-registration.ts'
import { databaseUrlFile } from '../../host/hep-persistence-postgres/contracts/postgres-store.ts'
import { deleteRetiredBusinessData, inspectRetiredBusinessData, type RetiredBusinessData, type RetiredInstance } from '../../host/hep-persistence-postgres/contracts/retired-business-data.ts'
import { invalidateGatewayProjection } from '../../host/hep-instances/contracts/route-projection-write.ts'
import { invalidateBusinessAuthorityProjection } from '../../host/hep-business-control/contracts/authority-projection.ts'
import { evaluationArtifactRelative } from '../../host/hep-persistence-postgres/contracts/evaluation-artifacts.ts'
import { evaluationSource } from '../../host/hep-evaluation/contracts/legacy-evaluation.ts'
import { workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'
import { corePostgresPaths } from './postgres-core.mts'
import { bundlePaths } from './bundle-layout.mts'
import { businessSnapshotSelection } from './business-snapshot.mts'
import { run } from './fsutil.mts'
import { discoverDocker, instanceDockerResources, purgeDocker, stopDocker, type DockerState } from './installation-docker.mts'
import { containedBy, type InstallationLocation } from './installation-files.mts'
import { sha256File, sha256Text } from './manifest.mts'
import type { PlatformServiceState } from './platform-service-state.mts'

type Scope = { source: InstallationLocation; targetRoot: string; packageSha256: string }
type LocalResource = { path: string; device: number; inode: number; directory: boolean; digest?: string }
type DeploymentRef = { name: string; object: string }
type RetirementPlan = {
  schemaVersion: 1
  workspace: string
  sourceRoot: string
  targetRoot: string
  packageSha256: string
  targets: RetiredInstance[]
  projects: Array<[string, string]>
  docker: DockerState
  files: LocalResource[]
  refs: DeploymentRef[]
  database: RetiredBusinessData
}
type Service = { state: PlatformServiceState; sessions: string[] }
type Journal = { digest: string; plan: RetirementPlan; actor: string; service?: Service; phase: 'confirmed' | 'docker' | 'database' | 'complete' }

const journalPath = (targetRoot: string) => targetRoot + '.retired-source-cleanup.json'
const localDigest = (plan: RetirementPlan) => sha256Text(JSON.stringify(plan))

function owningDatabase({ prefix, dataRoot }: InstallationLocation) {
  const configured = databaseUrlFile(prefix)
  if (!configured || !postgresInstanceRegistry(prefix)) {
    throw Error('永久清除需要可核对身份和关联数据的 PostgreSQL 权威登记')
  }
  const local = corePostgresPaths(dataRoot)
  return resolve(configured) === local.appUrlFile ? local.adminUrlFile : configured
}

function checkedPath(root: string, path: string) {
  const absolute = dataPath(root, path)
  if (!containedBy(root, absolute) || absolute === root) throw Error('清除目标越过数据根')
  const info = lstatSync(absolute, { throwIfNoEntry: false })
  if (!info) return
  if (realpathSync(absolute) !== absolute || !info.isDirectory() && !info.isFile()) {
    throw Error(`清除目标或父目录含链接或特殊文件：${path}`)
  }
  if (readMountEntries().some(mount => containedBy(absolute, mount.path))) {
    throw Error(`清除目标内仍有宿主挂载：${path}`)
  }
  return { absolute, info }
}

function fileResource(root: string, path: string, digest?: string) {
  const current = checkedPath(root, path)
  if (!current) return
  const { absolute, info } = current
  if (digest && (!info.isFile() || sha256File(absolute) !== digest)) throw Error(`待清除评测证据摘要不一致：${path}`)
  return { path, device: info.dev, inode: info.ino, directory: info.isDirectory(), ...(digest && { digest }) }
}

function sourceCachePaths(root: string, target: RetiredInstance) {
  const cache = workspaceLocalPath(root, 'artifacts', 'business-sources', target.commit)
  const identity = readBusinessIdentity(target.source)
  if (!identity?.tag || identity.id !== target.agent) throw Error('待清除固定版本身份不一致')
  return [identity.variantId ? join(cache, '_variants', identity.id, identity.variantId) : join(cache, identity.id)]
}

function evidenceAndBuilds(root: string, database: RetiredBusinessData, exclusiveCommits: ReadonlySet<string>) {
  const workspace = workspaceIdentity(root)
  const artifacts = database.artifacts.map(row => {
    if (evaluationArtifactRelative(workspace, row.sha256) !== row.rel_path) {
      throw Error('评测存储路径无法确认')
    }
    return [workspaceLocalPath(root, 'artifacts', row.rel_path), row.sha256] as const
  })
  const histories = database.runs.flatMap(({ run_key }) => [
    join(root, 'evolution/runs', run_key),
    workspaceLocalPath(root, 'evaluation-jobs', run_key + '.json'),
    workspaceLocalPath(root, 'evaluation-staging', run_key),
  ])
  const buildRoot = workspaceLocalPath(root, 'artifacts', 'business-builds')
  const builds = lstatSync(buildRoot, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(buildRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)).flatMap(({ name }) => {
      const absolute = join(buildRoot, name)
      const receipt = checkedPath(root, relative(root, join(absolute, 'receipt.json')))
      if (!receipt?.info.isFile()) return []
      const { key, commit, inputSha256 } = JSON.parse(readFileSync(receipt.absolute, 'utf8'))
      return key === name && exclusiveCommits.has(commit) && !inputSha256 ? [absolute] : []
    }) : []
  return [...artifacts, ...[...histories, ...builds].map(path => [path] as const)]
}

function selectedInstances(root: string, targets: RetiredInstance[], registrations: Awaited<ReturnType<typeof listInstanceRegistrations>>) {
  return targets.map(target => {
    const registration = registrations.find(row => row.name === target.name)
    if (!registration || registration.instance_id !== target.instanceId || registration.source_id !== target.source
      || registration.business_control?.runtime_generation !== target.generation) throw Error(`实例 ${target.name} 在扫描期间发生了变化`)
    const instance = managedInstanceTargetFromRegistration(root, target.name, registration)
    for (const [key, expected] of [['home_directory', 'dsh-home'], ['project_workspace_host', 'project-workspace']]) {
      if (registration[key!] && registration[key!] !== join(instance.directory, expected!)) {
        throw Error(`实例 ${target.name} 的 HOME 或工作副本与其他安装共享或不在登记范围`)
      }
    }
    return instance
  })
}

function deploymentRefs(sourceRoot: string, commits: ReadonlySet<string>): DeploymentRef[] {
  const repository = join(sourceRoot, bundlePaths.business)
  if (!lstatSync(join(repository, '.git', 'shallow'), { throwIfNoEntry: false })?.isFile()) return []
  const git = (...args: string[]) => run('git', ['--no-replace-objects', '-C', repository, ...args]).trim()
  const head = git('rev-parse', 'HEAD')
  const protectedObjects = new Set([head, ...businessSnapshotSelection(repository, head).refs.map(ref => ref.object)])
  const rows = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/hep/versions', 'refs/hep/ancestors', 'refs/hep/asset')
  return rows.split('\n').flatMap(row => {
    const [name, object] = row.split(' ')
    return name && object && commits.has(object) && !protectedObjects.has(object) ? [{ name, object }] : []
  })
}

function assertEvaluationScope(root: string, targets: RetiredInstance[], database: RetiredBusinessData) {
  const legacy = evaluationSource(root)
  const selected = new Set(targets.flatMap(target => [target.source, target.fixedSource]))
  const importedRuns = new Set(database.runs.map(run => run.run_key))
  if (legacy.issues.length || legacy.runs.some(run => selected.has(String(run.manifest.source_id)) && !importedRuns.has(run.id))) {
    throw Error('旧评测文件包含未完成对账的记录，须先核对 PostgreSQL 迁移与归档')
  }
  if (legacy.decisions.some(decision => decision.runs.some(run => importedRuns.has(run)))) {
    throw Error('旧评测判定仍引用待清除 Run，须先按评测迁移合同归档')
  }
}

export async function planRetiredBusinessSources(scope: Scope, targets: RetiredInstance[]): Promise<RetirementPlan | undefined> {
  if (!targets.length) return
  const { source } = scope, root = source.dataRoot
  const registrations = await listInstanceRegistrations(source.prefix, root)
  const instances = selectedInstances(root, targets, registrations)
  const projects = instances.map(({ name, project }): [string, string] => [project, name])
  if (new Set(projects.map(([project]) => project)).size !== projects.length) throw Error('待清除实例共用 Docker 项目')
  const dockerInventory = await discoverDocker(source)
  const docker = instanceDockerResources(dockerInventory, source.workspaceId, new Map(projects))
  const database = await inspectRetiredBusinessData(root, owningDatabase(source), targets)
  assertEvaluationScope(root, targets, database)
  const keep = registrations.filter(registration => !targets.some(target => target.instanceId === registration.instance_id))
  const exclusiveCommits = new Set(targets.map(target => target.commit).filter(commit =>
    !keep.some(registration => registration.source_ref === 'git:' + commit || registration.source_id?.endsWith('@' + commit))))
  const candidates = [...evidenceAndBuilds(root, database, exclusiveCommits),
    ...[...instances.map(instance => instance.directory), ...targets.flatMap(target => sourceCachePaths(root, target))].map(path => [path] as const)]
  const files = candidates.flatMap(([absolute, digest]) => {
    const owned = fileResource(root, relative(root, absolute), digest)
    return owned ? [owned] : []
  })
  const protectedBinds = dockerInventory.containers.filter(container => !docker.containers.some(item => item.id === container.id))
    .flatMap(container => (container.binds ?? []).filter(mount => mount.Type === 'bind').map(mount => mount.Source))
  if (files.some(file => protectedBinds.some(mount => containedBy(join(root, file.path), mount) || containedBy(mount, join(root, file.path))))) {
    throw Error('清除目标仍被其他实例挂载')
  }
  const sourceRoot = source.roots[0]!.path
  return { schemaVersion: 1, workspace: source.workspaceId, packageSha256: scope.packageSha256,
    sourceRoot, targetRoot: scope.targetRoot, targets, projects, docker, database,
    refs: deploymentRefs(sourceRoot, exclusiveCommits),
    files: [...new Map(files.map(file => [file.path, file])).values()].sort((a, b) => a.path.localeCompare(b.path)) }
}

export function describeRetirement(plan: RetirementPlan | undefined) {
  if (!plan) return undefined
  return { digest: localDigest(plan), workspace: plan.workspace, instances: plan.targets,
    containers: plan.docker.containers.map(item => item.name), volumes: plan.docker.volumes.map(item => item.name),
    networks: plan.docker.networks.map(item => item.name), files: plan.files.map(item => item.path), refs: plan.refs.map(ref => ref.name),
    runs: plan.database.runs.map(item => item.run_key), feedback: plan.database.feedback,
    decisions: plan.database.decisions, evidenceBytes: plan.database.artifacts.reduce((bytes, row) => bytes + Number(row.bytes), 0),
    warning: '确认后将永久删除所列版本的独占数据，升级失败回退不会恢复这些数据' }
}

function validateJournal(scope: Scope, value: Journal) {
  const { plan } = value
  if (plan?.schemaVersion !== 1 || plan.workspace !== scope.source.workspaceId || plan.packageSha256 !== scope.packageSha256
    || plan.sourceRoot !== scope.source.roots[0]!.path || plan.targetRoot !== scope.targetRoot
    || value.digest !== localDigest(plan) || !['confirmed', 'docker', 'database', 'complete'].includes(value.phase)) {
    throw Error('永久清除记录与本工作区、介质或升级目标不符')
  }
  return value
}

export function pendingSourceRetirement(scope: Scope) {
  const path = journalPath(scope.targetRoot)
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid?.() || (info.mode & 0o077) !== 0) {
    throw Error('永久清除记录的归属无效')
  }
  return validateJournal(scope, JSON.parse(readFileSync(path, 'utf8')) as Journal)
}

function saveJournal(scope: Scope, entry: Journal) {
  const file = journalPath(scope.targetRoot)
  atomicWrite(dirname(file), file, JSON.stringify(entry) + '\n', 0o600)
}

export async function confirmRetiredBusinessSources(plan: RetirementPlan, confirmation?: string) {
  const report = describeRetirement(plan)!
  const warning = JSON.stringify(report, null, 2)
  process.stderr.write(warning + '\n')
  if (confirmation === report.digest) return
  if (confirmation !== undefined || !process.stdin.isTTY) {
    throw Error('永久删除需要与本次预览一致的 --confirm-purge <计划摘要>')
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  try {
    if (await prompt.question('输入 DELETE 确认永久删除并继续升级。其他输入取消。\n') !== 'DELETE') throw Error('已取消升级')
  } finally { prompt.close() }
}

function verifyRetirementResources(root: string, files: LocalResource[]) {
  return files.flatMap(file => {
    const current = fileResource(root, file.path, file.digest)
    if (current && !isDeepStrictEqual(current, file)) throw Error(`清除文件在确认后已变更：${file.path}`)
    return current ? [current] : []
  })
}

function verifyDockerSubset(current: DockerState, planned: DockerState) {
  const matches = (a: object, b: object) => isDeepStrictEqual(a, b)
  if (current.containers.some(item => !planned.containers.some(prior => item.id === prior.id))
    || current.volumes.some(item => !planned.volumes.some(prior => matches(item, prior)))
    || current.networks.some(item => !planned.networks.some(prior => item.id === prior.id))) {
    throw Error('Docker 资源在确认后已变更')
  }
}

async function clearDocker(scope: Scope, plan: RetirementPlan) {
  const { source } = scope, root = source.dataRoot
  const current = instanceDockerResources(await discoverDocker(source), source.workspaceId, new Map(plan.projects))
  verifyDockerSubset(current, plan.docker)
  verifyRetirementResources(root, plan.files)
  stopDocker(current)
  purgeDocker(current)
  const observed = instanceDockerResources(await discoverDocker(source), source.workspaceId, new Map(plan.projects))
  if (observed.containers.length || observed.volumes.length || observed.networks.length) throw Error('Docker 资源清除后回读失败')
}

function clearRetiredFiles(root: string, plan: RetirementPlan) {
  for (const file of verifyRetirementResources(root, plan.files)) {
    rmSync(dataPath(root, file.path), { recursive: file.directory })
  }
  if (verifyRetirementResources(root, plan.files).length) throw Error('文件清除后回读失败')
}

function clearDeploymentRefs(plan: RetirementPlan) {
  if (!plan.refs.length) return
  const repository = join(plan.sourceRoot, bundlePaths.business)
  const args = ['--no-replace-objects', '-C', repository]
  const eligible = deploymentRefs(plan.sourceRoot, new Set(plan.targets.map(target => target.commit)))
  const remove = []
  for (const ref of plan.refs) {
    const observed = run('git', [...args, 'for-each-ref', '--format=%(refname) %(objectname)', ref.name]).trim()
    if (!observed) continue
    if (observed !== ref.name + ' ' + ref.object || !eligible.some(item => isDeepStrictEqual(item, ref))) {
      throw Error('离线快照引用在清除前变化或成为当前版本依赖')
    }
    remove.push(`delete ${ref.name} ${ref.object}`)
  }
  if (remove.length) run('git', [...args, 'update-ref', '--no-deref', '--stdin'], { input: remove.join('\n') + '\n' })
}

export async function purgeRetiredBusinessSources(scope: Scope, planned: RetirementPlan,
  options: { resume?: boolean; quiesce: () => void; service?: Service }) {
  const { source } = scope, root = source.dataRoot
  const release = await acquireManagedInstanceLock(120_000, new AbortController().signal)
  try {
    let entry = pendingSourceRetirement(scope)
    if (entry && !options.resume) throw Error('存在待恢复的永久清除操作，请用原介质和 --resume 继续')
    if (!entry) {
      const fresh = await planRetiredBusinessSources(scope, planned.targets)
      if (!fresh || localDigest(planned) !== localDigest(fresh)) throw Error('清除计划已变化，请重新预览并确认')
      entry = { digest: localDigest(fresh), plan: fresh, phase: 'confirmed', actor: userInfo().username, service: options.service }
      saveJournal(scope, entry)
    }
    options.quiesce()
    if (entry.phase === 'confirmed') {
      await clearDocker(scope, entry.plan)
      entry.phase = 'docker'
      saveJournal(scope, entry)
    }
    if (entry.phase === 'docker') {
      verifyRetirementResources(root, entry.plan.files)
      invalidateGatewayProjection(root)
      invalidateBusinessAuthorityProjection(root)
      await deleteRetiredBusinessData(root, owningDatabase(source), entry.plan.targets, entry.plan.database, entry)
      entry.phase = 'database'
      saveJournal(scope, entry)
    }
    if (entry.phase === 'database') {
      clearRetiredFiles(root, entry.plan)
      clearDeploymentRefs(entry.plan)
      entry.phase = 'complete'
      saveJournal(scope, entry)
    }
    return describeRetirement(entry.plan)
  } finally { release() }
}

export function finishSourceRetirement(scope: Scope) {
  if (pendingSourceRetirement(scope)?.phase === 'complete') rmSync(journalPath(scope.targetRoot))
}
