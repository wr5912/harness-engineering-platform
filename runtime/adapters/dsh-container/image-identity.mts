import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { readRuntimeRole, type RuntimeRole } from './runtime-role.mts'

const adapterRoot = import.meta.dirname
const buildFiles = ['Dockerfile', 'apt-mirror.sh', 'build-image.sh', 'dsh-cli.sh', 'runtime-role.mts',
  'omit-dsh-mcp-test-deps.mjs', 'stage-standalone.mts', 'sdk-runner.mts', 'sdk-preset.mts', 'sdk-profile.patch.yml',
  'sdk-module-links.mts', 'prepare-verification-home.mjs', 'runtime-packages.mjs', 'profile-bundles.mjs', 'runtime-environment.mts']
const artifacts = ['standalone-bootstrap.js', 'standalone-plugin.js', 'standalone-bridge.js',
  'standalone-connection.js', 'standalone-knowledge.js']
const digest = (bytes: Buffer | string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
const warn = (message: string) => console.error('DSH source warning: ' + message)

export function imageInputDigests(adapter = adapterRoot, lockPath = join(adapter, 'source.lock.json'), role: RuntimeRole = 'standalone') {
  const program = resolve(adapter, '../../..')
  const paths = new Map<string, string>([[basename(lockPath), lockPath], ...buildFiles.map(name => [name, join(adapter, name)] as [string, string])])
  function addFiles(directory: string) {
    if (!existsSync(directory)) return
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.gitignore') continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) addFiles(path)
      else if (statSync(path, { throwIfNoEntry: false })?.isFile()) paths.set(relative(adapter, path), path)
    }
  }
  for (const directory of ['standalone-deps', 'runtime-compat']) addFiles(join(adapter, directory))
  if (role === 'managed') {
    paths.set('managed-dsh-projection.mts', join(adapter, 'managed-dsh-projection.mts'))
    paths.set('platform/build-env.mts', join(program, 'platform/build-env.mts'))
  }
  for (const name of ['model-binding-runtime.js', ...(role === 'standalone' ? artifacts : [])]) {
    paths.set('standalone/' + name, join(program, 'platform/plugin/lib', name))
  }
  const web = join(program, 'runtime/adapters/dsh-web/lib')
  const manifestPath = join(web, 'build.outputs.json')
  paths.set('web/build.outputs.json', manifestPath)
  let outputs: string[]
  try {
    const { files, schemaVersion } = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (schemaVersion !== 1 || !Array.isArray(files) || !files.length || new Set(files).size !== files.length
      || files.some(name => typeof name !== 'string' || !/^[A-Za-z0-9_-]+\.mjs$/.test(name))) {
      throw new Error('期望 schemaVersion=1 和不重复的 .mjs 文件名列表')
    }
    outputs = files
  } catch (error) {
    warn('Web 构建输出清单不可用：' + manifestPath + '；' + (error as Error).message + '；使用目录中的实际文件。')
    outputs = existsSync(web) ? readdirSync(web).filter(name => name.endsWith('.mjs') && statSync(join(web, name), { throwIfNoEntry: false })?.isFile()) : []
  }
  for (const name of outputs) paths.set('web/' + name, join(web, name))
  return Object.fromEntries([...paths.keys()].sort().flatMap(name => {
    const path = paths.get(name)!
    const stat = statSync(path, { throwIfNoEntry: false })
    if (!stat?.isFile() || lstatSync(path).isSymbolicLink()) warn('构建输入缺失或为链接：' + path + '；按实际可读文件记录。')
    return stat?.isFile() ? [[name, digest(readFileSync(path))]] : []
  }))
}

export function imageBuildFingerprint(lock: Record<string, unknown>, platform: string, digests: Record<string, string>, role: RuntimeRole) {
  if (!['linux/amd64', 'linux/arm64'].includes(platform)) throw new Error('unsupported DSH image platform: ' + platform)
  const payload = { version: '3', platform, source_lock: lock, input_digests: digests, ...(role === 'managed' ? { runtime_role: role } : {}) }
  return digest(JSON.stringify(payload, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value))
}

export function nativeImagePlatform() {
  const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch as 'x64' | 'arm64']
  if (!arch || process.platform !== 'linux') throw new Error('unsupported DSH image host: ' + process.platform + '/' + process.arch)
  return 'linux/' + arch
}

export function standardImage({ adapter = adapterRoot, lockPath = join(adapter, 'source.lock.json'),
  platform = nativeImagePlatform(), role = 'standalone' as RuntimeRole, lock }: {
  adapter?: string; lockPath?: string; platform?: string; role?: RuntimeRole; lock?: Record<string, unknown>
} = {}) {
  const source = lock ?? JSON.parse(readFileSync(lockPath, 'utf8'))
  if (!source || Array.isArray(source) || typeof source !== 'object') throw new Error('来源锁必须是对象')
  if (source.schema_version !== '1.1' || 'platform' in source) warn('来源记录版本或固定平台字段有调整，继续读取实际记录。')
  for (const key of ['repository', 'commit', 'tree', 'pnpm_lock_sha256', 'package_manager', 'node_base', 'local_image_tag', 'cli_version']) {
    if (typeof source[key] !== 'string' || !source[key]) warn('来源记录未提供 ' + key + '，继续使用实际运行资源。')
  }
  const build_fingerprint = imageBuildFingerprint(source, platform, imageInputDigests(adapter, lockPath, role), role)
  const roleSuffix = role === 'managed' ? '-managed' : ''
  const local_image_tag = (source.local_image_tag || 'hep_runtime:local') + roleSuffix + '-' + platform.split('/')[1] + '-' + build_fingerprint.slice(7, 19)
  return { ...source, platform, build_fingerprint, local_image_tag }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: {
      adapter: { type: 'string' }, 'lock-path': { type: 'string' }, 'lock-stdin': { type: 'boolean' },
      'runtime-role': { type: 'string' }, 'image-identity-for': { type: 'string' },
      'image-metadata': { type: 'boolean' }, 'image-input-digests': { type: 'boolean' },
    } })
    const role = readRuntimeRole(values['runtime-role'])
    const adapter = values.adapter ?? adapterRoot
    const lockPath = values['lock-path'] ?? join(adapter, 'source.lock.json')
    if (values['image-input-digests']) console.log(JSON.stringify(imageInputDigests(adapter, lockPath, role)))
    else {
      const lock = values['lock-stdin'] ? JSON.parse(readFileSync(0, 'utf8')) : undefined
      const image = standardImage({ adapter, lockPath, platform: values['image-identity-for'], role, lock })
      console.log(JSON.stringify(values['image-metadata'] ? image : { tag: image.local_image_tag, fingerprint: image.build_fingerprint }))
    }
  } catch (error) { console.error('DSH source resolution failed: ' + (error as Error).message); process.exitCode = 1 }
}
