import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { composeProcessEnvironment } from '../../runtime/adapters/dsh-container/instance-compose.mts'
import { setEnvironment } from '../env/config.mts'
import { workspaceLocalPath } from '../paths.mts'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { backupDatabase, postgresImage, restoreDatabase } from './backup.mts'
import { createStore, databaseUrlFile, inspectStore, migrateStore, readDatabaseUrl } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
const template = fileURLToPath(new URL('./core.compose.yaml', import.meta.url))

export function corePostgresPaths(dataRoot: string, id = workspaceIdentity(dataRoot).id) {
  if (!/^workspace-[a-zA-Z0-9-]+$/.test(id)) throw new Error('PostgreSQL 工作区 ID 无效')
  const scope = id.toLowerCase() === id ? id : createHash('sha256').update(id).digest('hex').slice(0, 24)
  const directory = workspaceLocalPath(dataRoot, 'postgres')
  return {
    workspaceId: id, project: 'hep-' + scope + '-core', directory,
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
  const result = spawnSync('docker', args, { env: composeProcessEnvironment(values), encoding: 'utf8', timeout: 90_000 })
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
  return { containers, volumes }
}

function readSecret(path: string) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.mode & 0o077) throw new Error('PostgreSQL 私有凭据文件必须为权限 0600 的实体文件')
  const value = readFileSync(path, 'utf8').trim()
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('PostgreSQL 私有凭据文件格式无效')
  return value
}

function setPrivateFile(path: string, value: string) {
  const temporary = path + '.' + randomUUID()
  try {
    writeFileSync(temporary, value + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } finally { rmSync(temporary, { force: true }) }
}

export function startCorePostgres(local: CorePostgresPaths, image = corePostgresImage(local)) {
  verifyOwnership(local)
  const adminPassword = readSecret(local.adminSecret), appPassword = readSecret(local.appSecret)
  compose(local, image, ['up', '-d', '--no-build', '--wait', '--wait-timeout', '55'])
  const address = compose(local, image, ['port', 'postgres', '5432'])
  if (!/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(address)) throw new Error('PostgreSQL 必须只绑定主机环回地址')
  setPrivateFile(local.adminUrlFile, 'postgresql://postgres:' + adminPassword + '@' + address + '/hep')
  setPrivateFile(local.appUrlFile, 'postgresql://hep_runtime:' + appPassword + '@' + address + '/hep')
  return address
}

export function stopCorePostgres(local: CorePostgresPaths, image = corePostgresImage(local)) {
  if (verifyOwnership(local).containers.length) compose(local, image, ['stop', 'postgres'])
}

export function purgeCorePostgres(local: CorePostgresPaths, image = corePostgresImage(local)) {
  const state = verifyOwnership(local)
  if (state.containers.length || state.volumes.length) compose(local, image, ['down', '--volumes'])
}

async function ensureApplicationRole(local: CorePostgresPaths) {
  const password = readSecret(local.appSecret)
  const db = createStore(readDatabaseUrl(local.adminUrlFile))
  try {
    const existing = await sql`select 1 from pg_roles where rolname = 'hep_runtime'`.execute(db)
    if (!existing.rows.length) await sql.raw("CREATE ROLE hep_runtime LOGIN PASSWORD '" + password + "'").execute(db)
    await sql`grant hep_app to hep_runtime`.execute(db)
  } finally {
    await db.destroy()
  }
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
      const recovery = backupDatabase(migrationUrlFile, join(directory, 'before-migrate-' + randomUUID() + '.dump'), image)
      try { await migrateStore(migrationUrlFile) }
      catch (error) { restoreDatabase(migrationUrlFile, recovery.archive, image); throw error }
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
    recovery = backupDatabase(local.adminUrlFile, join(directory, 'before-migrate-' + randomUUID() + '.dump'), image)
  }
  try {
    await migrateStore(local.adminUrlFile)
  } catch (error) {
    if (recovery) restoreDatabase(local.adminUrlFile, recovery.archive, image)
    throw error
  }
  await ensureApplicationRole(local)
  const status = await inspectStore(local.appUrlFile)
  if (status.state !== 'ready') throw new Error('应用角色无法使用本工作区 PostgreSQL')
  if (!isAbsolute(local.appUrlFile)) throw new Error('数据库凭据路径无效')
  setPrivateFile(local.imageReference, image)
  setEnvironment({ root, entries: ['HEP_DATABASE_URL_FILE=' + local.appUrlFile] })
  return { location: 'local', workspace_id: local.workspaceId, project: local.project, address, status }
}
