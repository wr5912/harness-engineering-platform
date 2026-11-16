import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { agentCommand } from './agent/process.mts'
import { downloadFile } from './download.mts'
import type { AgentPackageHooks } from './agent/types.mts'
import { prepareDockerResources } from './docker-resources.mts'
import { sha256File, type Arch } from './manifest.mts'

// https://github.com/docker/buildx/releases/expanded_assets/v0.30.1
export const buildxResource = { version: '0.30.1', sha256: {
  amd64: 'c37114fcd034025ec68e224657c8a5a850df472ded3ddcbca75ad3a7ebb9710d',
  arm64: '31d012d52d6df68aef4b55db62330967b562811f0de30cdfaa4505f314797c76',
} }
interface BuildHostHooks extends AgentPackageHooks {
  command?: typeof agentCommand
  resources?: typeof prepareDockerResources
}

/** 打包机需要构建能力；安装机只使用包内 Engine/Compose 与现成镜像。 */
export async function ensureBuildHost(programRoot: string, hooks: BuildHostHooks = {}) {
  if (process.platform !== 'linux' || !['arm64', 'x64'].includes(process.arch)) throw new Error('标准 Runtime 打包机须为 Linux AMD64 或 ARM64')
  const arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const command = hooks.command ?? agentCommand
  const ready = async (args: string[], executable = 'docker') => {
    try { await command(executable, args, { signal: hooks.signal }); return true }
    catch { hooks.signal?.throwIfAborted(); return false }
  }
  const bootstrap = join(programRoot, 'platform/deploy/bootstrap-docker.sh')
  const engineReady = await ready(['info'])
  if (!engineReady || !await ready([bootstrap, '--check-compose'], 'bash')) {
    if (!engineReady && process.getuid?.() !== 0) throw new Error('打包机缺少可用的 Docker Engine；首次自动准备需要 root，已有 Docker 的用户无需提权')
    hooks.onProgress?.({ stage: 'resources', message: '正在自动准备打包机的 Docker 与 Compose' })
    const resources = join(programRoot, '.local/docker-resources', arch)
    await (hooks.resources ?? prepareDockerResources)(arch, resources, hooks)
    await command('bash', [bootstrap, resources], { signal: hooks.signal })
    if (!await ready(['info']) || !await ready([bootstrap, '--check-compose'], 'bash')) throw new Error('打包机 Docker/Compose 准备后仍不可用，请检查引导程序与 Docker 服务日志')
  }
  if (await ready(['buildx', 'version'])) return
  const target = join(process.env.DOCKER_CONFIG || join(homedir(), '.docker'), 'cli-plugins/docker-buildx')
  if (existsSync(target)) throw new Error(`已有 Buildx 插件不可用，请检查 ${target}；原文件保留`)
  hooks.onProgress?.({ stage: 'resources', message: `正在准备打包机的 Buildx ${buildxResource.version}` })
  const cache = join(programRoot, '.local/build-tools/buildx', buildxResource.version, arch)
  const binary = join(cache, 'docker-buildx')
  mkdirSync(cache, { recursive: true })
  const expected = buildxResource.sha256[arch]
  if (!existsSync(binary) || sha256File(binary) !== expected) {
    const staging = mkdtempSync(join(cache, '.download-')), partial = join(staging, 'docker-buildx')
    try {
      const url = `https://github.com/docker/buildx/releases/download/v${buildxResource.version}/buildx-v${buildxResource.version}.linux-${arch}`
      await downloadFile(url, partial, { signal: hooks.signal, command })
      if (sha256File(partial) !== expected) throw new Error('Buildx 官方发行包 SHA256 不匹配，未安装插件')
      chmodSync(partial, 0o755); renameSync(partial, binary)
    } finally { rmSync(staging, { recursive: true, force: true }) }
  }
  mkdirSync(dirname(target), { recursive: true })
  const partial = `${target}.${randomUUID()}.partial`
  try { copyFileSync(binary, partial); chmodSync(partial, 0o755); renameSync(partial, target) }
  finally { rmSync(partial, { force: true }) }
  if (!await ready(['buildx', 'version'])) throw new Error('Buildx 准备后仍无法执行，请检查插件装载诊断')
}
