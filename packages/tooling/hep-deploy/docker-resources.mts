import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createWorkspaceOperation } from '../../host/hep-context/contracts/paths.ts'
import { agentCommand } from './agent/process.mts'
import { downloadFile } from './download.mts'
import type { AgentPackageHooks } from './agent/types.mts'
import { collectEntries, sha256File, verifyEntries, writeChecksums, type Arch, type FileEntry } from './manifest.mts'

// 已在当前平台验证的版本；更新时显式修改，不在打包过程中追随 latest。
export const dockerResourceVersions = { docker: '29.1.5', compose: '5.0.1' } as const
const engineFiles = ['containerd', 'containerd-shim-runc-v2', 'ctr', 'docker', 'dockerd', 'docker-init', 'docker-proxy', 'runc']
type ResourceSource = { kind: 'official-download' | 'mirror-download' | 'local-binaries' | 'provided-directory'; location: string; upstream: string; upstreamSha256?: string }
export interface DockerResourceManifest {
  schemaVersion: 1
  arch: Arch
  version: string
  composeVersion: string
  sources: { docker: ResourceSource; compose: ResourceSource }
  /** 文件中的清单只列两个载荷；函数返回值另含 manifest.json 与 SHA256SUMS，供外层包核对。 */
  files: FileEntry[]
}
export interface DockerResourceHooks extends AgentPackageHooks {
  offline?: boolean
  reuseLocal?: boolean
  sourceDirectory?: string
  dockerVersion?: string
  composeVersion?: string
  command?: typeof agentCommand
  download?: (url: string, target: string, signal?: AbortSignal) => Promise<void>
}

function validateDynamicSegment(bytes: Buffer, header: number, path: string) {
  const start = Number(bytes.readBigUInt64LE(header + 8)), size = Number(bytes.readBigUInt64LE(header + 32))
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || start + size > bytes.length) throw new Error(`ELF 动态段不完整：${path}`)
  for (let entry = start; entry + 16 <= start + size; entry += 16) {
    const tag = bytes.readBigInt64LE(entry)
    if (tag === 0n) break
    if (tag === 1n) throw new Error(`二进制依赖共享库，不能作为静态离线资源：${path}`)
  }
}

/** 不携带宿主动态加载器或 glibc；直接检查 ELF 程序头，不依赖 file/readelf。 */
export function validateStaticLinuxExecutable(path: string, arch: Arch): void {
  const bytes = readFileSync(path)
  if (bytes.length < 64 || bytes.readUInt32BE(0) !== 0x7f454c46 || bytes[4] !== 2 || bytes[5] !== 1) throw new Error(`不是 Linux ELF64 静态二进制：${path}`)
  if (bytes.readUInt16LE(18) !== (arch === 'amd64' ? 62 : 183)) throw new Error(`二进制架构不是 linux/${arch}：${path}`)
  const offset = Number(bytes.readBigUInt64LE(32)), width = bytes.readUInt16LE(54), count = bytes.readUInt16LE(56)
  if (!count || width < 56 || !Number.isSafeInteger(offset) || offset + width * count > bytes.length) throw new Error(`ELF 程序头不完整：${path}`)
  for (let index = 0; index < count; index++) {
    const header = offset + index * width, type = bytes.readUInt32LE(header)
    if (type === 3) throw new Error(`二进制依赖宿主动态加载器，不能作为静态离线资源：${path}`)
    if (type === 2) validateDynamicSegment(bytes, header, path)
  }
}

function executable(name: string): string | undefined {
  return (process.env.PATH ?? '').split(':').map(directory => join(directory, name)).find(path => {
    try { return lstatSync(path).isFile() || lstatSync(path).isSymbolicLink() } catch { return false }
  })
}

/** 已准备目录只核对平台、版本、普通文件和摘要；不启动或解包宿主程序。 */
export function verifyDockerResourceFiles(directory: string, arch: Arch, versions: { docker?: string; compose?: string } = {}): DockerResourceManifest {
  if (!['amd64', 'arm64'].includes(arch)) throw new Error('Docker 资源只支持 amd64/arm64')
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')) as DockerResourceManifest
  const version = versions.docker ?? dockerResourceVersions.docker, composeVersion = versions.compose ?? dockerResourceVersions.compose
  const expected = [`docker-${version}.tgz`, 'docker-compose']
  if (manifest.schemaVersion !== 1 || manifest.arch !== arch || manifest.version !== version || manifest.composeVersion !== composeVersion
    || !Array.isArray(manifest.files) || manifest.files.length !== 2 || new Set(manifest.files.map(file => file.path)).size !== 2
    || manifest.files.some(file => !expected.includes(file.path) || file.type !== 'file' || !/^[0-9a-f]{64}$/.test(file.sha256 ?? ''))
    || !manifest.sources?.docker || !manifest.sources?.compose) throw new Error('Docker 资源清单架构、版本或文件声明不符')
  const problems = verifyEntries(directory, manifest.files, ['manifest.json', 'SHA256SUMS'])
  if (problems.length) throw new Error(`Docker 资源文件不符：${problems.join('；')}`)
  const lines = readFileSync(join(directory, 'SHA256SUMS'), 'utf8').trim().split('\n')
  const entries = lines.map(line => line.match(/^([0-9a-f]{64})  ([a-zA-Z0-9.-]+)$/))
  const checked = new Map(entries.filter(entry => entry !== null).map(entry => [entry![2], entry![1]]))
  if (lines.length !== 3 || checked.size !== 3 || [...expected, 'manifest.json'].some(path => checked.get(path) !== sha256File(join(directory, path)))) throw new Error('Docker 资源 SHA256SUMS 与文件不符')
  return { ...manifest, files: collectEntries(directory) }
}

/** 打包端收集官方静态 Engine/Compose；目标端只校验随包资源并调用同一 bootstrap。 */
export async function prepareDockerResources(arch: Arch, outputDir: string, hooks: DockerResourceHooks = {}): Promise<DockerResourceManifest> {
  if (!['amd64', 'arm64'].includes(arch)) throw new Error('Docker 资源只支持 amd64/arm64')
  const version = hooks.dockerVersion ?? dockerResourceVersions.docker, composeVersion = hooks.composeVersion ?? dockerResourceVersions.compose
  if (![version, composeVersion].every(value => /^\d+\.\d+\.\d+$/.test(value))) throw new Error('Docker/Compose 资源必须使用明确的三段版本号')
  const output = resolve(outputDir), archiveName = `docker-${version}.tgz`, machine = arch === 'amd64' ? 'x86_64' : 'aarch64'
  const dockerUrl = `https://download.docker.com/linux/static/stable/${machine}/${archiveName}`
  const dockerMirrorUrl = `https://mirrors.aliyun.com/docker-ce/linux/static/stable/${machine}/${archiveName}`
  const composeUrl = `https://github.com/docker/compose/releases/download/v${composeVersion}/docker-compose-linux-${machine}`
  const command = hooks.command ?? agentCommand
  const download = hooks.download ?? (async (url: string, target: string) => {
    if (hooks.offline) throw new Error(`离线准备缺少 Docker 资源：${basename(target)}；请先在联网打包机准备或指定 sourceDirectory`)
    await downloadFile(url, target, { signal: hooks.signal, command })
  })
  const hostArch: Arch | undefined = process.platform === 'linux' ? process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : undefined : undefined
  const probe = async (path: string, args: string[], expected: string) => {
    validateStaticLinuxExecutable(path, arch)
    if (arch !== hostArch) return
    const result = await command(path, args, { signal: hooks.signal })
    if (!new RegExp(`(?:^|[^0-9.])v?${expected.replaceAll('.', '\\.')}([^0-9.]|$)`).test(result)) throw new Error(`资源实际版本不符：${path}；预期 ${expected}，实际 ${result.trim()}`)
  }
  const validateArchive = async (archive: string, staging: string) => {
    const names = (await command('tar', ['-tzf', archive], { signal: hooks.signal })).trim().split('\n')
    if (names.some(name => name !== 'docker/' && !/^docker\/[a-z0-9-]+$/.test(name)) || engineFiles.some(name => !names.includes(`docker/${name}`))) throw new Error('Docker 归档目录或必需组件不完整')
    const listing = await command('tar', ['-tvzf', archive], { signal: hooks.signal })
    if (listing.trim().split('\n').some(line => !['-', 'd'].includes(line[0]))) throw new Error('Docker 静态归档不能包含链接或特殊文件')
    const temporary = mkdtempSync(join(staging, 'engine-check-'))
    try {
      await command('tar', ['-xzf', archive, '--no-same-owner', '--no-same-permissions', '-C', temporary], { signal: hooks.signal })
      for (const name of readdirSync(join(temporary, 'docker'))) validateStaticLinuxExecutable(join(temporary, 'docker', name), arch)
      await probe(join(temporary, 'docker/docker'), ['--version'], version)
      await probe(join(temporary, 'docker/dockerd'), ['--version'], version)
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  }
  const manifestPath = join(output, 'manifest.json')
  if (existsSync(manifestPath)) {
    try {
      return verifyDockerResourceFiles(output, arch, { docker: version, compose: composeVersion })
    } catch (error) { hooks.signal?.throwIfAborted(); hooks.onProgress?.({ stage: 'resources', message: `Docker 资源缓存需重新准备：${(error as Error).message}` }) }
  }
  mkdirSync(dirname(output), { recursive: true })
  const staging = createWorkspaceOperation(resolve(import.meta.dirname, '../../..'), 'docker-resources', existsSync(output) ? output : dirname(output))
  try {
    const archive = join(staging, archiveName), compose = join(staging, 'docker-compose')
    let dockerSource: ResourceSource | undefined, composeSource: ResourceSource | undefined
    let dockerArchiveValidated = false
    if (hooks.sourceDirectory) {
      copyFileSync(join(hooks.sourceDirectory, archiveName), archive)
      copyFileSync(join(hooks.sourceDirectory, 'docker-compose'), compose)
      dockerSource = { kind: 'provided-directory', location: resolve(hooks.sourceDirectory), upstream: dockerUrl }
      composeSource = { kind: 'provided-directory', location: resolve(hooks.sourceDirectory), upstream: composeUrl }
      const sourceManifest = join(hooks.sourceDirectory, 'manifest.json')
      if (existsSync(sourceManifest)) {
        const previous = verifyDockerResourceFiles(hooks.sourceDirectory, arch, { docker: version, compose: composeVersion })
        dockerSource = previous.sources.docker
        composeSource = previous.sources.compose
      }
    } else if (hooks.reuseLocal !== false && hostArch === arch) {
      const local = mkdtempSync(join(staging, 'local-engine-'))
      try {
        mkdirSync(join(local, 'docker'))
        for (const name of engineFiles) {
          const source = executable(name)
          if (!source) throw new Error(`本机缺少 ${name}`)
          validateStaticLinuxExecutable(source, arch)
          copyFileSync(realpathSync(source), join(local, 'docker', name))
        }
        await probe(join(local, 'docker/docker'), ['--version'], version)
        await probe(join(local, 'docker/dockerd'), ['--version'], version)
        await command('tar', ['-czf', archive, '-C', local, 'docker'], { signal: hooks.signal })
        dockerSource = { kind: 'local-binaries', location: '当前 PATH 的静态 Docker 组件', upstream: dockerUrl }
      } catch { hooks.signal?.throwIfAborted() }
      finally { rmSync(local, { recursive: true, force: true }) }
      const candidates = [process.env.DOCKER_CLI_PLUGIN_EXTRA_DIRS?.split(':').map(path => join(path, 'docker-compose')) ?? [],
        process.env.DOCKER_CONFIG ? [join(process.env.DOCKER_CONFIG, 'cli-plugins/docker-compose')] : [],
        ['/usr/local/lib/docker/cli-plugins/docker-compose', '/usr/libexec/docker/cli-plugins/docker-compose', '/usr/lib/docker/cli-plugins/docker-compose']].flat()
      for (const path of candidates) {
        try {
          await probe(path, ['version', '--short'], composeVersion)
          copyFileSync(realpathSync(path), compose)
          composeSource = { kind: 'local-binaries', location: realpathSync(path), upstream: composeUrl }
          break
        } catch { hooks.signal?.throwIfAborted() }
      }
    }
    if (hooks.offline && (!dockerSource || !composeSource)) throw new Error('离线准备缺少 Docker/Compose 静态资源；请先在联网打包机准备或指定 sourceDirectory')
    if (!dockerSource) {
      for (const url of [dockerMirrorUrl, dockerUrl]) {
        hooks.signal?.throwIfAborted()
        hooks.onProgress?.({ stage: 'resources', message: `正在打包机获取 Docker ${version} ${url === dockerMirrorUrl ? '阿里云镜像' : '官方后备'}静态 linux/${arch} 资源` })
        rmSync(archive, { force: true })
        try {
          await download(url, archive, hooks.signal)
          await validateArchive(archive, staging)
          dockerArchiveValidated = true
          dockerSource = { kind: url === dockerMirrorUrl ? 'mirror-download' : 'official-download', location: url, upstream: dockerUrl }
          break
        } catch (error) {
          hooks.signal?.throwIfAborted()
          if (url === dockerUrl) throw error
          hooks.onProgress?.({ stage: 'resources', message: `Docker 国内镜像获取或内容校验失败，改用同版本官方后备：${(error as Error).message}` })
        }
      }
    }
    if (!composeSource) {
      hooks.onProgress?.({ stage: 'resources', message: `正在打包机获取 Compose ${composeVersion} 官方 linux/${arch} 资源` })
      await download(composeUrl, compose, hooks.signal)
      const checksum = join(staging, '.compose.sha256')
      try {
        await download(`${composeUrl}.sha256`, checksum, hooks.signal)
        const expected = readFileSync(checksum, 'utf8').trim().split(/\s+/)[0]
        if (!/^[0-9a-f]{64}$/i.test(expected) || sha256File(compose) !== expected) throw new Error('Compose 官方 SHA-256 与下载文件不符')
        composeSource = { kind: 'official-download', location: composeUrl, upstream: composeUrl, upstreamSha256: expected }
      } finally { rmSync(checksum, { force: true }) }
    }
    chmodSync(compose, 0o755)
    if (!dockerArchiveValidated) await validateArchive(archive, staging)
    await probe(compose, ['version', '--short'], composeVersion)
    const manifest: DockerResourceManifest = { schemaVersion: 1, arch, version, composeVersion, sources: { docker: dockerSource!, compose: composeSource }, files: collectEntries(staging) }
    writeFileSync(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
    writeChecksums(staging, manifest.files)
    mkdirSync(output, { recursive: true })
    const previous = readdirSync(output)
    for (const name of previous) {
      if (!/^docker-\d+\.\d+\.\d+\.tgz$/.test(name) && !['docker-compose', 'manifest.json', 'SHA256SUMS'].includes(name)) throw new Error(`Docker 资源目录包含其他文件，请使用专用目录：${join(output, name)}`)
    }
    const published = [archiveName, 'docker-compose', 'SHA256SUMS', 'manifest.json']
    for (const name of published) renameSync(join(staging, name), join(output, name))
    for (const name of previous) if (!published.includes(name)) rmSync(join(output, name))
    return { ...manifest, files: collectEntries(output) }
  } finally { rmSync(staging, { recursive: true, force: true }) }
}
