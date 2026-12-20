import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { composeProcessEnvironment } from '../../host/hep-context/contracts/docker-process-environment.ts'
import { setEnvironment } from '../../host/hep-context/contracts/environment.ts'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'
import { backupDatabase, postgresImage, restoreDatabase } from './postgres-archive.mts'
import { installationStdio } from './fsutil.mts'
import { ensureLocalPostgresApplicationRole } from '@harness-engineering-platform/hep-persistence-postgres/local-application-role'
import { readLocalPostgresPassword, writePrivatePostgresFile } from '@harness-engineering-platform/hep-persistence-postgres/postgres-credentials'
import { databaseUrlFile, inspectStore, migrateStore } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

const template = fileURLToPath(new URL('./postgres.compose.yaml', import.meta.url))
const adminSecretTarget = '/run/secrets/hep_pg_admin_password'

export function corePostgresPaths(dataRoot: string, id = workspaceIdentity(dataRoot).id) {
  if (!/^workspace-[a-zA-Z0-9-]+$/.test(id)) throw new Error('PostgreSQL 工作区 ID 无效')
  const scope = id.toLowerCase() === id ? id : createHash('sha256').update(id).digest('hex').slice(0, 24)
  const directory = workspaceLocalPath(dataRoot, 'postgres')
  return {
    workspaceId: id, project: 'hep-' + scope + '-core', directory, dataRoot: resolve(dataRoot),
    adminSecret: join(directory, 'admin.secret'), appSecret: join(directory, 'app.secret'),
    adminUrlFile: join(directory, 'admin.url'), appUrlFile: join(directory, 'app.url'),
    imageReference: join(directory, 'image.ref'),
  }
}

export type CorePostgresPaths = ReturnType<typeof corePostgresPaths>

export function corePostgresImage(local: CorePostgresPaths, override?: string): string {
  const selected = override ?? (existsSync(local.imageReference) ? readFileSync(local.imageReference, 'utf8').trim() : postgresImage)
  if (!/^[a-z0-9][a-z0-9_.:/-]*$/.test(selected)) throw new Error('PostgreSQL 镜像引用无效')
  return selected
}

function docker(args: string[], values: NodeJS.ProcessEnv = {}) {
  const result = spawnSync('docker', args, { env: composeProcessEnvironment(values), encoding: 'utf8', timeout: 90_000, stdio: installationStdio() })
  if (result.error || result.status) throw new Error('PostgreSQL Docker 操作失败，请检查当前工作区 Compose 和本机镜像', { cause: result.error })
  return result.stdout.trim()
}

function compose(local: CorePostgresPaths, image: string, args: string[]) {
  return docker(['compose', '--env-file', '/dev/null', '--project-name', local.project, '--file', template, ...args], {
    HEP_POSTGRES_PROJECT: local.project, HEP_WORKSPACE_ID: local.workspaceId,
    HEP_POSTGRES_SECRET_FILE: local.adminSecret, HEP_POSTGRES_IMAGE: image,
  })
}

export function corePostgresResources(local: CorePostgresPaths) {
  const filter = ['--filter', 'label=io.hep.workspace=' + local.workspaceId, '--filter', 'label=io.hep.component=postgres']
  const project = ['--filter', 'label=com.docker.compose.project=' + local.project]
  const containers = docker(['ps', '-a', ...filter, ...project, '--format', '{{.Names}} {{.State}}']).split('\n').filter(Boolean)
  const volumes = docker(['volume', 'ls', ...filter, ...project, '--format', '{{.Name}}']).split('\n').filter(Boolean)
  return { containers, volumes }
}

function verifyOwnership(local: CorePostgresPaths) {
  const { containers, volumes } = corePostgresResources(local)
  const project = ['--filter', 'label=com.docker.compose.project=' + local.project]
  const projectContainers = docker(['ps', '-a', ...project, '--format', '{{.Names}} {{.State}}']).split('\n').filter(Boolean)
  const projectVolumes = docker(['volume', 'ls', ...project, '--format', '{{.Name}}']).split('\n').filter(Boolean)
  const networks = docker(['network', 'ls', ...project, '--format', '{{.Name}}'])
  const ownedNetworks = docker(['network', 'ls', ...project, '--filter', 'label=io.hep.workspace=' + local.workspaceId,
    '--filter', 'label=io.hep.component=postgres', '--format', '{{.Name}}'])
  if (containers.length !== projectContainers.length || volumes.length !== projectVolumes.length || networks !== ownedNetworks) {
    throw new Error('同名 PostgreSQL Compose 项目含未标明本工作区归属的资源')
  }
  return { containers, volumes, hasResources: !!(containers.length || volumes.length || networks) }
}

function bindsAdminSecret(local: CorePostgresPaths, containers: string[]) {
  if (containers.length !== 1) return false
  const name = containers[0].split(' ')[0]
  const mounts: { Type: string; Source: string; Destination: string; RW: boolean }[] = JSON.parse(
    docker(['container', 'inspect', '--format', '{{json .Mounts}}', name]))
  return mounts.some(mount => mount.Destination === adminSecretTarget && mount.Type === 'bind'
    && mount.Source === local.adminSecret && mount.RW === false)
}

export function startCorePostgres(local: CorePostgresPaths, image = corePostgresImage(local)) {
  const { containers } = verifyOwnership(local)
  if (containers.length > 1) throw new Error('同一工作区只能有一个 PostgreSQL 容器')
  const adminPassword = readLocalPostgresPassword(local.adminSecret), appPassword = readLocalPostgresPassword(local.appSecret)
  // Compose 可能沿用原容器的文件型 secret 挂载。数据根换位时重建容器并沿用命名卷。
  const recreate = containers.length > 0 && !bindsAdminSecret(local, containers)
  if (recreate && !/ (?:created|exited)$/u.test(containers[0])) {
    throw new Error('PostgreSQL 容器仍在使用另一数据根的凭据；请先停止原安装的数据库')
  }
  compose(local, image, ['up', '-d', '--no-build', ...(recreate ? ['--force-recreate'] : []), '--wait', '--wait-timeout', '55'])
  if (!bindsAdminSecret(local, corePostgresResources(local).containers)) throw new Error('PostgreSQL 的凭据挂载未绑定当前数据根')
  const address = compose(local, image, ['port', 'postgres', '5432'])
  if (!/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(address)) throw new Error('PostgreSQL 必须只绑定主机环回地址')
  writePrivatePostgresFile(local.dataRoot, local.adminUrlFile, 'postgresql://postgres:' + adminPassword + '@' + address + '/hep')
  writePrivatePostgresFile(local.dataRoot, local.appUrlFile, 'postgresql://hep_runtime:' + appPassword + '@' + address + '/hep')
  return address
}

export function stopCorePostgres(local: CorePostgresPaths, image = corePostgresImage(local)) {
  if (verifyOwnership(local).containers.length) compose(local, image, ['stop', 'postgres'])
}

/** 切换安装目录时释放原文件挂载，保留本工作区的网络和命名卷。 */
export function detachCorePostgres(local: CorePostgresPaths, image = corePostgresImage(local)) {
  if (!verifyOwnership(local).containers.length) return
  compose(local, image, ['stop', 'postgres'])
  compose(local, image, ['rm', '--force', 'postgres'])
  if (verifyOwnership(local).containers.length) throw new Error('未能解除 PostgreSQL 容器的安装目录挂载')
}

export function purgeCorePostgres(local: CorePostgresPaths, image = corePostgresImage(local)) {
  if (!verifyOwnership(local).hasResources) return
  compose(local, image, ['down', '--volumes'])
  if (verifyOwnership(local).hasResources) throw new Error('本工作区仍有 PostgreSQL 容器、卷或网络尚未回收')
}

export async function initializeCorePostgres(root: string, dataRoot: string, selectedImage?: string, migrationUrlFile?: string) {
  const local = corePostgresPaths(dataRoot)
  const image = corePostgresImage(local, selectedImage)
  const configured = databaseUrlFile(root)
  if (configured && resolve(configured) !== local.appUrlFile) {
    if (!migrationUrlFile) return { location: 'external', status: await inspectStore(configured) }
    const previous = await inspectStore(migrationUrlFile)
    if (previous.state === 'schema_mismatch' && previous.applied?.length) {
      const directory = workspaceLocalPath(dataRoot, 'backups', 'postgres')
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const recovery = backupDatabase(migrationUrlFile, join(directory, 'before-migrate-' + randomUUID() + '.dump'), image, dataRoot)
      try { await migrateStore(migrationUrlFile) }
      catch (error) { restoreDatabase(migrationUrlFile, recovery.archive, image, undefined, false, dataRoot); throw error }
    } else {
      await migrateStore(migrationUrlFile)
    }
    return { location: 'external', status: await inspectStore(configured) }
  }
  const owned = verifyOwnership(local)
  if ((owned.containers.length || owned.volumes.length) && (!existsSync(local.adminSecret) || !existsSync(local.appSecret))) {
    throw new Error('已存在 PostgreSQL 资源；须先找回本工作区的连接凭据再启动')
  }
  mkdirSync(local.directory, { recursive: true, mode: 0o700 })
  for (const path of [local.adminSecret, local.appSecret]) {
    if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' })
  }
  const address = startCorePostgres(local, image)
  const previous = await inspectStore(local.adminUrlFile)
  if (previous.state === 'unreachable') throw new Error('本工作区 PostgreSQL 已启动，数据库凭据验证失败')
  let recovery
  if (previous.state === 'schema_mismatch' && previous.applied?.length) {
    const directory = workspaceLocalPath(dataRoot, 'backups', 'postgres')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    recovery = backupDatabase(local.adminUrlFile, join(directory, 'before-migrate-' + randomUUID() + '.dump'), image, dataRoot)
  }
  try {
    await migrateStore(local.adminUrlFile)
  } catch (error) {
    if (recovery) restoreDatabase(local.adminUrlFile, recovery.archive, image, undefined, false, dataRoot)
    throw error
  }
  await ensureLocalPostgresApplicationRole(local.adminUrlFile, readLocalPostgresPassword(local.appSecret))
  const status = await inspectStore(local.appUrlFile)
  if (status.state !== 'ready') throw new Error('应用角色无法使用本工作区 PostgreSQL')
  if (!isAbsolute(local.appUrlFile)) throw new Error('数据库凭据路径无效')
  writePrivatePostgresFile(local.dataRoot, local.imageReference, image)
  setEnvironment({ root, entries: ['HEP_DATABASE_URL_FILE=' + local.appUrlFile] })
  return { location: 'local', workspace_id: local.workspaceId, project: local.project, address, status }
}
