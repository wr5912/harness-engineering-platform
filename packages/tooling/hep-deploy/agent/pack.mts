import { workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { sha256File } from '../manifest.mts'
import { assertStandardRuntimeImage, runtimePreparation } from '../standard-runtime.mts'
import { archiveOutputScratch, publishArchive, zipArguments, writeZipInstaller } from '../fsutil.mts'
import { readSelectedZipFiles } from '../zip.mts'
import { inspectKnowledge, collectKnowledge } from '../knowledge/index.mts'
import { assertAgentSnapshotSource, inspectAgentSnapshot } from './snapshot.mts'
import { assertAgentRuntimeStillSelected, defaultAgentResourcesDir, saveAgentRuntimeImage, selectAgentRuntime } from './prepare.mts'
import { inspectImage } from '../image.mts'
import { agentSeed } from './seed.mts'
import { platformGroupUrl } from '../../../host/hep-mcp/contracts/platform-links.ts'
import { agentCommand } from './process.mts'
import { writeRuntimeBundle } from './runtime/index.mts'
import { nodeForTarget } from './runtime/compact.mts'
import { copyNativeHarness, harnessDigest, standaloneManifestPaths, writeExportRecord } from './layout.mts'
import { authoredHarnessFiles } from '../../../host/hep-assets/contracts/installed-harness-digest.ts'
import { nativeStandaloneProfile, standalonePathsForSource } from '../../../runtime/hep-business-runtime/adapter/standalone/source.mts'
import type { AgentPackageHooks, AgentPackageInput, AgentPackageManifest, AgentSourceSnapshot } from './types.mts'
import { deploymentRuntimeEnvironment } from '../deployment-environment.mts'
import { verifyDockerResourceFiles } from '../docker-resources.mts'
import { allocateDshWork } from '../dsh/scratch.mts'
import { readPluginPublicationMedia, readRetainedPluginRelease, selectPluginReleaseMedia, stageInstalledPluginReleaseMedia,
  stagePluginReleaseMedia } from '../plugin-release-media.mts'
import { pluginRuntimePins } from '../../../host/hep-context/contracts/plugin-release-media.ts'

export { defaultAgentResourcesDir } from './prepare.mts'
export { agentSeed } from './seed.mts'
export type { AgentPackageInput, AgentPackageHooks, AgentPackageManifest } from './types.mts'

const knowledgeRoots = (snapshot: AgentSourceSnapshot, staging?: string) => {
  const paths = standaloneManifestPaths(snapshot.source)
  return [{
    root: staging ? join(staging, 'harness') : snapshot.candidate,
    label: 'candidate',
    // 包含原生工作区、Preset、角色及项目扩展；插件研发说明由运行入口明确引用时再递归收集。
    include: snapshot.files.filter(file => file.path.startsWith('assets/')
      && (!`harness/${file.sourcePath}`.startsWith(paths.managed + '/') || `harness/${file.sourcePath}` === paths.profilePatch))
      .map(file => file.sourcePath),
  }]
}

function previewPluginRuntime(input: AgentPackageInput) {
  const media = input.pluginPublicationSnapshot ? readPluginPublicationMedia(resolve(input.pluginPublicationSnapshot))
    : readRetainedPluginRelease(input.programRoot, input.assetRoot, undefined, `business:${input.agentId}`)?.media
  return media && pluginRuntimePins(selectPluginReleaseMedia(media, input.agentId).packages)
}

/** 预览只公开摘要和缺口，不返回连接 Header、模型 Key 或配置种子。 */
export function previewAgentPackage(input: AgentPackageInput) {
  const normalized = { ...input, resourcesDir: input.resourcesDir ?? defaultAgentResourcesDir(input) }
  const snapshot = inspectAgentSnapshot(normalized)
  const issues: Array<{ code: string; message: string; path?: string }> = []
  let image
  let dependenciesReady = false
  try {
    const selection = selectAgentRuntime(normalized)
    let localAvailable = false
    try { localAvailable = inspectImage(selection.image.id).id === selection.image.id } catch { /* 仅有归档时由准备或打包执行实测。 */ }
    image = { id: selection.image.id,
      tag: selection.tag, fingerprint: selection.image.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'],
      arch: input.arch, warnings: selection.warnings, localAvailable, archiveAvailable: Boolean(selection.archive),
      archiveSha256: selection.archiveSha256 }
    if (localAvailable) {
      try {
        assertStandardRuntimeImage(input.programRoot, input.assetRoot, input.arch, {
          id: image.id, reuseDefault: !input.currentRuntime, publishedRuntime: previewPluginRuntime(input),
        }, input.experimentId)
        dependenciesReady = true
      } catch (error) { issues.push({ code: 'dependencies_missing', message: `标准 Runtime 镜像依赖校验失败：${(error as Error).message}` }) }
    }
  } catch (error) {
    issues.push({ code: 'resources_missing', message: (error as Error).message })
  }
  if (image) {
    try { verifyDockerResourceFiles(workspaceLocalPath(input.programRoot, 'docker-resources', input.arch), input.arch) }
    catch { issues.push({ code: 'docker_resources_missing', message: `缺少已核验的 ${input.arch} Docker 资源，请先运行 agent-prepare。` }) }
  }
  try { nodeForTarget(input.programRoot, input.arch) }
  catch (error) { issues.push({ code: 'node_resource_missing', message: (error as Error).message }) }
  const knowledge = inspectKnowledge({ roots: knowledgeRoots(snapshot), mode: input.mode })
  return {
    agentId: snapshot.agentId, experimentId: snapshot.experimentId, profile: snapshot.source.profile ?? 'web', arch: input.arch, mode: input.mode,
    ...(snapshot.source.variant_id ? { variantId: snapshot.source.variant_id, sourcePath: snapshot.source.source_path, sourceCommit: snapshot.git.commit } : {}),
    candidateSha256: snapshot.candidateSha256, dirty: snapshot.git.dirty,
    files: snapshot.files.map(file => ({ path: `harness/${file.sourcePath}`, sha256: file.sha256 })),
    omitted: snapshot.omitted,
    dependencyPackages: snapshot.dependencies.map(({ path, kind, name, dependencies }) => ({ path, kind: kind ?? 'node', name, dependencies,
      ready: dependenciesReady, ...(!dependenciesReady ? { reason: '请核对镜像依赖校验结果，或在准备资源时校验归档' } : {}) })),
    resourceReady: Boolean(image) && !issues.some(issue => ['docker_resources_missing', 'node_resource_missing'].includes(issue.code)), issues, image,
    knowledge,
  }
}

async function copy(source: string, target: string, hooks: AgentPackageHooks): Promise<void> {
  hooks.signal?.throwIfAborted()
  mkdirSync(dirname(target), { recursive: true })
  await agentCommand('/bin/cp', ['-a', '--no-preserve=ownership', '--', source, target], { signal: hooks.signal })
}

function deploymentSeed(input: AgentPackageInput, snapshot: AgentSourceSnapshot) {
  const configured = deploymentRuntimeEnvironment(input.assetRoot)
  const supplied = agentSeed(snapshot, input.seed, configured, id => platformGroupUrl(input.assetRoot, id, input.programRoot))
  const native = Boolean(standaloneManifestPaths(snapshot.source).home)
  const template = join(snapshot.candidate, native ? 'deployment.env.example' : 'dsh/workspace/deployment.env.example')
  const declared = existsSync(template) ? Object.keys(parseEnv(readFileSync(template, 'utf8'))) : []
  const publicNames = new Set([...Object.keys(configured), ...declared].filter(name => snapshot.source.optional_env_names?.includes(name)))
  const entries = Object.entries(supplied.environment ?? {})
  return { supplied, runtimeEnvironment: Object.fromEntries(entries.filter(([name]) => publicNames.has(name))),
    environment: Object.fromEntries(entries.filter(([name]) => !publicNames.has(name))) }
}

async function stageAgentAssets(input: AgentPackageInput, snapshot: AgentSourceSnapshot, staging: string, hooks: AgentPackageHooks) {
  const paths = standaloneManifestPaths(snapshot.source)
  const knowledgeDirectory = paths.home ? 'knowledge/offline' : 'dsh/workspace/knowledge/offline'
  hooks.onProgress?.({ stage: 'snapshot', message: '正在冻结所选版本的实际资产', total: snapshot.files.length })
  // 与资产一起冻结环境；后续知识下载期间不再读取源 .env。
  const { supplied, runtimeEnvironment, environment } = deploymentSeed(input, snapshot)
  copyNativeHarness(snapshot, staging, hooks.signal)
  const native = standalonePathsForSource(snapshot.source)
  if (native?.home === 'dsh-home') nativeStandaloneProfile(join(staging, 'harness'), native)
  hooks.onProgress?.({ stage: 'knowledge', message: input.mode === 'offline' ? '正在收集离线知识引用' : '正在核对已有本地知识' })
  const localSources = (input.knowledgeSources ?? []).map(item => {
    const file = snapshot.files.find(file => file.sourcePath === item.path || `harness/${file.sourcePath}` === item.path || file.path === item.path)
    if (!file) throw new Error('提供的离线资料不在当前版本已冻结的资产中')
    return { url: item.url, path: join(staging, 'harness', file.sourcePath) }
  })
  const knowledge = await collectKnowledge({ roots: knowledgeRoots(snapshot, staging), mode: input.mode,
    outDir: join(staging, 'harness', knowledgeDirectory), signal: hooks.signal,
    localSources, allowNetwork: false,
    onProgress: (progress: any) => hooks.onProgress?.({ stage: 'knowledge', message: progress.message ?? '正在收集引用资料' }) })
  const requiredKnowledge = knowledge.missing.filter(item => item.required)
  if (requiredKnowledge.length) throw new Error(`运行必需的离线知识尚未补齐（${requiredKnowledge.length} 项）：\n${requiredKnowledge.map(item => `${item.url ?? item.source}：${item.message}`).join('\n')}`)

  const seed = { ...supplied, environment: undefined, agentId: input.agentId, experimentId: input.experimentId,
    presetId: snapshot.source.preset_id, profilePatch: snapshot.source.patch, profile: snapshot.source.profile ?? 'web',
    environmentKeys: Object.keys(environment), sourceDigest: snapshot.candidateSha256,
    ...(input.mode === 'offline' && knowledge.indexPath ? { offlineKnowledge: {
      indexPath: paths.home ? `/opt/standalone/harness/${knowledgeDirectory}/index.json` : '/work/harness/workspace/knowledge/offline/index.json',
    } } : {}) }
  if (/\bsk-[A-Za-z0-9_-]{12,}/.test(JSON.stringify(seed.modelPatch ?? []))) throw new Error('模型凭据须通过专用环境配置引用，不可写入模型 Patch 常量')
  mkdirSync(join(staging, 'config/seed'), { recursive: true, mode: 0o700 })
  writeFileSync(join(staging, 'config/seed/standalone.json'), JSON.stringify(seed, null, 2) + '\n', { mode: 0o600 })
  writeFileSync(join(staging, 'config/seed/environment.llm-api-key'), JSON.stringify(environment, null, 2) + '\n', { mode: 0o600 })
  return { knowledge, knowledgeLocal: input.mode === 'offline' && existsSync(join(staging, 'harness', knowledgeDirectory, 'index.json')), runtimeEnvironment }
}

type AgentPackageManifestInput = { staging: string; name: string; knowledgeLocal: boolean; image: AgentPackageManifest['image'];
  runtime: Awaited<ReturnType<typeof writeRuntimeBundle>>; pluginMedia?: AgentPackageManifest['pluginMedia'] }

function stageAgentPluginMedia(input: AgentPackageInput, snapshot: AgentSourceSnapshot, staging: string) {
  if (input.pluginPublicationSnapshot && snapshot.git.dirty) throw new Error('独立插件发布介质需要固定业务来源')
  return input.pluginPublicationSnapshot ? stagePluginReleaseMedia(staging, input.pluginPublicationSnapshot, input.agentId)
    : stageInstalledPluginReleaseMedia(staging, input.programRoot, input.assetRoot, input.agentId)
}

function standalonePackageManifest(input: AgentPackageInput, snapshot: AgentSourceSnapshot,
  { staging, name, knowledgeLocal, image, runtime, pluginMedia }: AgentPackageManifestInput): AgentPackageManifest {
  const paths = standaloneManifestPaths(snapshot.source)
  const harness = join(staging, 'harness')
  return {
    schemaVersion: 3, kind: 'standalone-agent', package: { name, arch: input.arch, mode: input.mode, createdAt: new Date().toISOString(), sensitive: true },
    source: { agentId: input.agentId, experimentId: input.experimentId, candidateSha256: snapshot.candidateSha256,
      commit: snapshot.git.commit, dirty: snapshot.git.dirty, profile: snapshot.source.profile ?? 'web',
      ...(snapshot.source.variant_id ? { variantId: snapshot.source.variant_id, sourcePath: snapshot.source.source_path } : {}),
      paths, harnessSha256: harnessDigest(harness), files: paths.home === 'harness/dsh-home' ? authoredHarnessFiles(harness) : [], omitted: [] },
    image, knowledge: { mode: input.mode, local: knowledgeLocal }, files: [], sdkAdapter: runtime.sdkAdapter, runtimeAdapterSha256: runtime.runtimeAdapterSha256,
    sensitivePaths: ['config/seed/standalone.json', 'config/seed/environment.llm-api-key'],
    ...(pluginMedia && { pluginMedia }),
  }
}

async function writeAgentZip(staging: string, archive: string, image: { source: string; path: string },
  programRoot: string, hooks: AgentPackageHooks) {
  hooks.onProgress?.({ stage: 'archive', message: '正在生成安装包' })
  writeFileSync(archive, '', { mode: 0o600 })
  chmodSync(archive, 0o600)
  await agentCommand(process.execPath, zipArguments('create', staging, archive, image, programRoot), { signal: hooks.signal })
}

async function verifyPackagedImage(archive: string, image: AgentPackageManifest['image'], bytes: number, signal?: AbortSignal) {
  const entries = await readSelectedZipFiles(archive, name => name === image.archive ? bytes : undefined,
    async (_name, stream) => {
      const digest = createHash('sha256')
      for await (const chunk of stream) {
        signal?.throwIfAborted()
        digest.update(chunk)
      }
      if (digest.digest('hex') !== image.archiveSha256) throw new Error('镜像归档在出包期间发生变化')
    })
  if (!entries.has(image.archive)) throw new Error('独立 ZIP 缺少标准 Runtime 镜像归档')
}

/** 一次生成单个固定 Agent 的敏感安装包，不复制全数据根和历史仓库。 */
export async function packAgent(input: AgentPackageInput, hooks: AgentPackageHooks = {}) {
  const resourcesDir = resolve(input.resourcesDir ?? defaultAgentResourcesDir(input))
  const normalized = { ...input, resourcesDir }
  const { runtimePreparation: preparation = runtimePreparation() } = hooks
  hooks.signal?.throwIfAborted()
  hooks.onProgress?.({ stage: 'preview', message: '正在核对版本和运行资源' })
  const runtime = selectAgentRuntime(normalized, preparation)
  const snapshot = inspectAgentSnapshot(normalized)
  const hostResources = workspaceLocalPath(input.programRoot, 'docker-resources', input.arch)
  verifyDockerResourceFiles(hostResources, input.arch)
  const image = runtime.image
  const actualImage = { id: image.id, tag: runtime.tag, fingerprint: image.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'],
    arch: input.arch }

  const out = resolve(input.out ?? workspaceLocalPath(input.assetRoot, 'artifacts/agent-deployments'))
  mkdirSync(out, { recursive: true, mode: 0o700 })
  const name = `${input.agentId}-${snapshot.candidateSha256.slice(0, 12)}-${input.arch}-${input.mode}-${randomUUID().slice(0, 8)}`
  const temporary = allocateDshWork(input.assetRoot, 'data', 'agent-pack')
  const staging = join(temporary, 'bundle')
  const imagePath = runtime.archive ?? join(temporary, 'runtime-image.tar')
  const archive = join(out, `${name}.zip`)
  const published: string[] = []
  let output: ReturnType<typeof archiveOutputScratch> | undefined
  let result: { archive: string; size: number; sha256: string; manifest: AgentPackageManifest }
  try {
    mkdirSync(staging, { mode: 0o700 })
    const pluginMedia = stageAgentPluginMedia(input, snapshot, staging)
    if (!runtime.archive) {
      hooks.onProgress?.({ stage: 'image', message: '正在归档本机已核验的共享标准 Runtime' })
      await saveAgentRuntimeImage(image.id, imagePath, hooks)
    }
    const imageStat = statSync(imagePath)
    if (!imageStat.isFile()) throw new Error('标准运行镜像归档必须是普通文件')
    const archiveSha256 = runtime.archiveSha256 ?? sha256File(imagePath)
    const audit = assertStandardRuntimeImage(input.programRoot, input.assetRoot, input.arch, { archive: imagePath, id: image.id,
      reuseDefault: !input.currentRuntime, publishedRuntime: pluginMedia && pluginRuntimePins(pluginMedia.packages),
    }, input.experimentId, preparation)
    writeFileSync(join(staging, 'runtime-dependencies.validation.json'), JSON.stringify(audit, null, 2) + '\n')
    const { knowledge, knowledgeLocal, runtimeEnvironment } = await stageAgentAssets(input, snapshot, staging, hooks)
    hooks.onProgress?.({ stage: 'runtime', message: '正在装配独立 DSH 运行入口' })
    const runtimeBundle = await writeRuntimeBundle(staging, { programRoot: resolve(input.programRoot), imageTag: actualImage.tag ?? actualImage.id, imageId: actualImage.id,
      imageFingerprint: actualImage.fingerprint, runtimeEnvironment,
      arch: input.arch, agentId: input.agentId, experimentId: input.experimentId, presetId: snapshot.source.preset_id,
      profile: snapshot.source.profile ?? 'web', harnessRuntime: snapshot.source.harness_runtime,
      profilePatch: snapshot.source.patch })
    const bundledHostResources = join(staging, 'host-resources')
    await copy(realpathSync(hostResources), bundledHostResources, hooks)
    verifyDockerResourceFiles(bundledHostResources, input.arch)
    await copy(join(input.programRoot, 'packages/tooling/hep-deploy/bootstrap-docker.sh'), join(staging, 'runtime/bootstrap-docker.sh'), hooks)
    hooks.onProgress?.({ stage: 'image', message: '已核对标准镜像，归档时直接读取镜像文件' })
    const manifest = standalonePackageManifest(input, snapshot, { staging, name, runtime: runtimeBundle, knowledgeLocal, pluginMedia,
      image: { ...actualImage, archive: 'images/dsh-runtime.tar', archiveSha256 } })
    writeFileSync(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
    hooks.signal?.throwIfAborted()
    output = archiveOutputScratch(temporary, out)
    const partial = join(output.path, 'agent.zip')
    await writeAgentZip(staging, partial, { source: imagePath, path: manifest.image.archive }, input.programRoot, hooks)
    await verifyPackagedImage(partial, manifest.image, imageStat.size, hooks.signal)
    const sha256 = sha256File(partial)
    hooks.signal?.throwIfAborted()
    assertAgentRuntimeStillSelected(input, actualImage.id, archiveSha256, preparation)
    assertAgentSnapshotSource(snapshot)
    const checksumPath = join(output.path, 'agent.zip.sha256')
    writeFileSync(checksumPath, `${sha256}  ${name}.zip\n`, { mode: 0o600 })
    for (const [pending, complete] of [[partial, archive], [checksumPath, archive + '.sha256']] as const) {
      publishArchive(pending, complete)
      published.push(complete)
    }
    writeZipInstaller(out, 'agent', input.programRoot)
    writeExportRecord(input.assetRoot, name, { manifest, sourceFiles: snapshot.files, omitted: snapshot.omitted, knowledge, dependencies: audit.agentReports }, input.evidenceDir)
    result = { archive, size: statSync(archive).size, sha256, manifest }
  } catch (error) {
    for (const output of published) rmSync(output, { force: true })
    throw error
  } finally {
    try { output?.close() } finally { rmSync(temporary, { recursive: true, force: true }) }
    hooks.onProgress?.({ stage: 'cleanup', message: '本次导出的临时资产和半包已清理' })
  }
  hooks.onProgress?.({ stage: 'completed', message: '独立运行包已生成，临时资产已清理' })
  return result
}
