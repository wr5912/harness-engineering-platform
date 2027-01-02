import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'

const adapterRoot = import.meta.dirname
const lockName = 'source.lock.json'
const recipeFiles = [
  'Dockerfile',
  'dsh-cli.sh',
  'omit-dsh-mcp-test-deps.mts',
  'dsh-native-prebuilds.mjs',
  'apt-snapshot.sources',
  'apt-snapshot.sha256',
  'standalone-deps/package.json',
  'standalone-deps/package-lock.json',
  'standalone-deps/requirements.txt',
] as const

const digest = (bytes: Buffer | string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

function canonicalJson(value: unknown) {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
}

function recipeBytes(adapter: string, name: string) {
  const file = join(adapter, name)
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('标准 Runtime 构建输入必须是普通文件：' + name)
  }
  return readFileSync(file)
}

function recipeInput(name: typeof recipeFiles[number], bytes: Buffer) {
  if (name.endsWith('.json')) return canonicalJson(JSON.parse(bytes.toString('utf8')))
  if (name.endsWith('.sources')) {
    // Deb822 的空行分隔独立软件源。
    return bytes.toString('utf8').replace(/^[ \t]*#[^\n]*\n/gm, '').replace(/\r\n/g, '\n').trim() + '\n'
  }
  if (name === 'Dockerfile' || name.endsWith('requirements.txt')) {
    return bytes.toString('utf8').split(/\r?\n/).filter(line => {
      const trimmed = line.trim()
      return trimmed && (!trimmed.startsWith('#') || name === 'Dockerfile' && /^#\s*(?:syntax|escape|check)\s*=/i.test(trimmed))
    }).join('\n') + '\n'
  }
  return bytes
}

/** 与 Docker 的本地构建上下文共用输入清单。 */
export function imageInputDigests(adapter = adapterRoot, read = (name: string) => recipeBytes(adapter, name)) {
  return Object.fromEntries(recipeFiles.map(name => [name, digest(recipeInput(name, read(name)))]))
}

function stageImageContext(target: string, adapter: string) {
  mkdirSync(target, { recursive: true })
  if (readdirSync(target).length) throw new Error('标准 Runtime 构建上下文必须为空目录')
  for (const name of recipeFiles) {
    const destination = join(target, name)
    mkdirSync(dirname(destination), { recursive: true })
    writeFileSync(destination, recipeInput(name, recipeBytes(adapter, name)))
    chmodSync(destination, 0o644)
  }
}

export function imageBuildFingerprint(lock: Record<string, unknown>, platform: string, digests: Record<string, string>) {
  if (!['linux/amd64', 'linux/arm64'].includes(platform)) throw new Error('unsupported DSH image platform: ' + platform)
  if (Object.keys(digests).length !== recipeFiles.length || recipeFiles.some(name => !/^sha256:[a-f0-9]{64}$/.test(digests[name] ?? ''))) {
    throw new Error('标准 Runtime 指纹仅接受声明的实际构建输入')
  }
  const { commit, tree, pnpm_lock_sha256, cli_version, package_manager, node_base } = lock
  const base = typeof node_base === 'string' ? /@(sha256:[a-f0-9]{64})$/.exec(node_base)?.[1] : undefined
  if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit) ||
      typeof tree !== 'string' || !/^[a-f0-9]{40}$/.test(tree) ||
      typeof pnpm_lock_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(pnpm_lock_sha256) ||
      typeof cli_version !== 'string' || !cli_version ||
      typeof package_manager !== 'string' || !/^pnpm@\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(package_manager) || !base) {
    throw new Error('标准 Runtime 需要锁定 DSH 提交、源码树、版本、pnpm 锁、包管理器和 Node 基础镜像摘要')
  }
  return digest(canonicalJson({ version: '4', platform, source: { commit, tree, pnpm_lock_sha256, cli_version, package_manager, node_base: base }, input_digests: digests }))
}

export function nativeImagePlatform() {
  const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch as 'x64' | 'arm64']
  if (!arch || process.platform !== 'linux') throw new Error('unsupported DSH image host: ' + process.platform + '/' + process.arch)
  return 'linux/' + arch
}

export function standardImage({ adapter = adapterRoot, lockPath = join(adapter, lockName),
  platform = nativeImagePlatform(), lock }: {
  adapter?: string; lockPath?: string; platform?: string; lock?: Record<string, unknown>
} = {}) {
  const source = lock ?? JSON.parse(readFileSync(lockPath, 'utf8'))
  if (!source || Array.isArray(source) || typeof source !== 'object') throw new Error('来源锁必须是对象')
  const image_input_digests = imageInputDigests(adapter)
  const build_fingerprint = imageBuildFingerprint(source, platform, image_input_digests)
  const local_image_tag = 'hep_standard_image:' + String(source.commit).slice(0, 9) + '-' + platform.split('/')[1] + '-' + build_fingerprint.slice(7, 19)
  return { ...source, platform, build_fingerprint, local_image_tag, image_input_digests }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      adapter: { type: 'string' }, 'lock-path': { type: 'string' }, 'lock-stdin': { type: 'boolean' },
      'image-identity-for': { type: 'string' }, 'image-metadata': { type: 'boolean' },
      'image-input-digests': { type: 'boolean' }, 'stage-context': { type: 'string' },
    } })
    let adapter = values.adapter ?? adapterRoot
    const lockPath = values['lock-path'] ?? join(adapter, lockName)
    if (values['stage-context']) {
      stageImageContext(values['stage-context'], adapter)
      adapter = values['stage-context']
    }
    if (values['image-input-digests']) console.log(JSON.stringify(imageInputDigests(adapter)))
    else {
      const lock = values['lock-stdin'] ? JSON.parse(readFileSync(0, 'utf8')) : undefined
      const image = standardImage({ adapter, lockPath, platform: values['image-identity-for'], lock })
      console.log(JSON.stringify(values['image-metadata'] ? image : { tag: image.local_image_tag, fingerprint: image.build_fingerprint }))
    }
  } catch (error) { console.error('DSH source resolution failed: ' + (error as Error).message); process.exitCode = 1 }
}
