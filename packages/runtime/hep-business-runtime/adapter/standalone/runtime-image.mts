import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { composeProcessEnvironment } from '../../../../host/hep-context/contracts/docker-process-environment.ts'
import type { AgentPackageManifest } from '../../../../tooling/hep-deploy/agent/types.mts'
import { inspectImageArchive, verifyImageInfo } from '../../../../tooling/hep-deploy/image.mts'
import { sha256File, type Arch } from '../../../../tooling/hep-deploy/manifest.mts'
import { execute, ExecutionError, verifyRuntimeDshVersion } from '../instance-execution.mts'
import sourceLock from '../source.lock.json' with { type: 'json' }
export { sourceLock as standaloneDshSourceLock }

const runtimeArchive = 'images/dsh-runtime.tar'

export type StandaloneImageLaunch = { root: string; image: string; arch?: Arch; archiveSha256?: string;
  imageFingerprint?: string; runtimeAdapterPath?: string }

export function readRuntimeManifest(root: string, config: Record<string, string>, image: string) {
  const path = join(root, 'manifest.json')
  const manifest = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as AgentPackageManifest : undefined
  if (manifest?.image?.id && image !== manifest.image.id) throw Error('部署配置的 Runtime Image ID 与包清单不符')
  if (manifest?.package?.arch && config.AGENT_ARCH !== manifest.package.arch) throw Error('部署配置的 Runtime 架构与包清单不符')
  if (manifest?.image?.archiveSha256 !== undefined
    && (!/^[a-f0-9]{64}$/.test(manifest.image.archiveSha256) || manifest.image.fingerprint !== config.IMAGE_FINGERPRINT
      || manifest.image.arch !== config.AGENT_ARCH || manifest.image.archive !== runtimeArchive)) {
    throw Error('平台标准 Runtime 的安装清单身份与部署配置不符')
  }
  return manifest
}

export function verifiedRuntimeImageArchive(launch: StandaloneImageLaunch) {
  if (!launch.archiveSha256) throw new Error('独立安装需要平台原始标准 Runtime 归档和 SHA-256 登记')
  const archive = join(launch.root, runtimeArchive)
  if (!lstatSync(archive, { throwIfNoEntry: false })?.isFile() || realpathSync(archive) !== archive
    || sha256File(archive) !== launch.archiveSha256) throw new Error('随包镜像归档与平台标准 Runtime 原始 SHA-256 不符')
  const image = inspectImageArchive(archive, '', launch.arch)
  const problems = verifyImageInfo(image, { id: launch.image, arch: launch.arch, fingerprint: launch.imageFingerprint })
  if (problems.length) throw new Error('随包镜像归档与平台标准 Runtime 身份不一致：' + problems.join('、'))
  return archive
}

function checkDocker(root: string, env: NodeJS.ProcessEnv) {
  const script = join(root, 'runtime/bootstrap-docker.sh')
  const check = () => execute('bash', [script, '--check-compose'], { unchecked: true, env })
  if (check().code === 0) return
  execute('bash', [script, join(root, 'host-resources')], { stage: '离线准备 Docker', env, timeout: 360_000 })
  const checked = check()
  if (checked.code !== 0) throw new ExecutionError('Docker 离线准备', checked.code, checked.stderr)
}

export function confirmStandaloneRuntimeImage(launch: StandaloneImageLaunch, environment?: NodeJS.ProcessEnv) {
  const native = { x64: 'amd64', arm64: 'arm64' }[process.arch as 'x64' | 'arm64']
  if (!native || launch.arch && launch.arch !== native) throw new Error(`独立包架构 ${launch.arch ?? '未知'} 与本机架构 ${native ?? process.arch} 不符`)
  const env = composeProcessEnvironment(environment)
  checkDocker(launch.root, env)
  const inspect = ['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "org.harness-engineering-platform.dsh.image-build-fingerprint"}}', launch.image]
  let image = execute('docker', inspect, { env, unchecked: true })
  if (image.code !== 0) {
    execute('docker', ['load', '--input', verifiedRuntimeImageArchive(launch)], { env, timeout: 600_000 })
    image = execute('docker', inspect, { env })
  }
  const [imageId, actualPlatform, fingerprint] = image.stdout.trim().split(/\s+/)
  if (launch.image.startsWith('sha256:') && imageId !== launch.image) throw new Error('实际 Runtime Image ID 与部署配置不符')
  if (actualPlatform !== `linux/${native}`) throw new Error(`实际 Runtime 镜像架构应为 linux/${native}，发现 ${actualPlatform ?? '未知'}`)
  if (launch.archiveSha256 && fingerprint !== launch.imageFingerprint) throw new Error('实际 Runtime 镜像构建指纹与随包登记不符')
  verifyRuntimeDshVersion(imageId, sourceLock.cli_version, env, launch.runtimeAdapterPath ? 'standard' : 'cli')
  return imageId
}
