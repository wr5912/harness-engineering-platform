import { replaceWorkspaceDirectory, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { lfxRuntimeDirectory } from '../../host/hep-mcp/contracts/lfx-runtime-layout.ts'
import { assertPackagedNativePnpm, pnpmPackageRoot, prepareNativePnpm } from './build/build-env.mts'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { ensureDirectory } from '../../host/hep-context/contracts/directory-layout.ts'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { agentCommand } from './agent/process.mts'
import { copyTree, isGlibcLibrary, isSubpath, run } from './fsutil.mts'
import { verifySavedImage, expectedImage, findAvailableImage, inspectImage, inspectImageArchive, loadImageArchive, verifySharedRuntimeImage, verifyImageInfo, type ImageInfo } from './image.mts'
import { sha256File, type Arch } from './manifest.mts'
import { managerHomeSource } from '../../host/hep-context/contracts/manager-home.ts'
import type { AgentPackageHooks } from './agent/types.mts'
import { prepareDockerResources } from './docker-resources.mts'
import { standardNodeModulesRoot } from './standard-dependencies.mts'
import { ensureBuildHost } from './build-host.mts'
import { downloadFile } from './download.mts'
import { cachedBaseImage } from './base-image-resources.mts'
import { selectedRuntimeImage } from './runtime-image.mts'
import { copyPlatformRuntimeArchive, platformRuntimeArchive } from './runtime-image-archive.mts'
import { deploymentBuildEnvironment } from './release-config.mts'
import { assertStandardRuntimeImage } from './standard-runtime.mts'
import { assertDshNativePrebuilds } from '../../runtime/hep-business-runtime/adapter/dsh-native-prebuilds.mjs'
import { preparePlatformBusinessBuilds } from './business-build.mts'
import { allocateDshWork } from './dsh/scratch.mts'
import { assertOfflineManagerProfileDependencies, assertOfflineProgramDependencies, managerProfileAssets, managerProfileProject,
  managerSkillAssets, managerSkillDependencySource, offlineManagerSkillModules, programDependencyContracts, programDependencyProjects,
  projectDependencyFiles } from './program-dependencies.mts'
import { browserToolsForProgram } from './browser-image.mts'
import { legacyManagementHostBundle, managementHostBundle } from './profile/management-host-bundle.mts'

function preparationWarning(message: string, hooks: AgentPackageHooks = {}) {
  if (hooks.onProgress) hooks.onProgress({ stage: 'resources', message: `提醒：${message}` })
  else console.warn(`dsh-deploy: 提醒：${message}`)
}

/** 完整平台包从构建机缓存准备浏览器工具，离线时只接收已导入的匹配镜像。 */
export async function prepareBrowserTools(programRoot: string, dataRoot: string, arch: Arch, hooks: AgentPackageHooks = {}) {
  hooks.signal?.throwIfAborted()
  const expected = browserToolsForProgram(programRoot, arch)
  if (!expected) return
  const entry = join(programRoot, 'packages/runtime/hep-business-runtime/adapter/browser-tools.mts')
  if (expected.id) {
    hooks.onProgress?.({ stage: 'resources', message: `正在复用浏览器工具镜像 ${expected.tag}` })
    await agentCommand(process.execPath, [entry, 'verify-tools', '--arch', arch, '--data-root', dataRoot, '--json'],
      { signal: hooks.signal, cwd: programRoot, capture: false })
    return
  }
  if (hooks.offline) throw new Error(`离线准备缺少浏览器工具镜像 ${expected.tag}。请先导入指纹为 ${expected.fingerprint} 的镜像`)
  await ensureBuildHost(programRoot, hooks)
  hooks.onProgress?.({ stage: 'resources', message: `正在打包机准备浏览器工具镜像 ${expected.tag}` })
  await agentCommand(process.execPath, [entry, 'build-tools', '--arch', arch, '--data-root', dataRoot, '--json'],
    { signal: hooks.signal, cwd: programRoot, capture: false })
  const built = browserToolsForProgram(programRoot, arch)
  if (!built?.id || built.fingerprint !== expected.fingerprint) throw new Error('浏览器工具镜像构建结果与准备时的源码身份不一致')
}

/** 平台和独立资源共用同一标准镜像构建入口。 */
export async function prepareLocalRuntimeImage({ programRoot, dataRoot, arch, source }: { programRoot: string; dataRoot: string; arch: Arch; source?: string }, hooks: AgentPackageHooks = {}) {
  hooks.signal?.throwIfAborted()
  const expected = expectedImage(programRoot, arch)
  const matches = (image?: ImageInfo): image is ImageInfo => !!image && !verifySharedRuntimeImage(image, { arch, fingerprint: expected.fingerprint }).length
  const selected = selectedRuntimeImage(dataRoot)
  let image = selected?.arch === arch ? findAvailableImage({ ...selected, arch }) : undefined
  if (!matches(image)) image = findAvailableImage({ ...expected, arch })
  if (!matches(image)) {
    if (hooks.offline) throw new Error('离线准备缺少标准 Runtime 镜像：linux/' + arch + '，期望指纹 ' + expected.fingerprint)
    const sources = deploymentBuildEnvironment(dataRoot)
    await ensureBuildHost(programRoot, hooks)
    hooks.onProgress?.({ stage: 'resources', message: '正在构建目标架构的标准 Runtime 镜像' })
    const baseImage = cachedBaseImage(programRoot, arch)
    await agentCommand('bash', [join(programRoot, 'packages/runtime/hep-business-runtime/adapter/build-image.sh'), '--arch', arch, ...(source ? ['--source', source] : []),
      ...(baseImage ? ['--base-image-archive', baseImage] : [])], {
      signal: hooks.signal, cwd: programRoot, capture: false, env: { ...process.env, ...sources, HARNESS_ASSET_ROOT: dataRoot },
    })
    image = inspectImage(expected.tag)
  }
  const problems = verifySharedRuntimeImage(image, { arch, fingerprint: expected.fingerprint })
  if (problems.length) throw new Error(problems.join('；'))
  return image
}

function preparedRuntimeArchive(programRoot: string, dataRoot: string, arch: Arch, archive: string, agentSource: string | undefined,
  hooks: AgentPackageHooks, imageId?: string, archiveSha256?: string) {
  const expected = expectedImage(programRoot, arch)
  if (archiveSha256 && (!imageId || !existsSync(archive) || sha256File(archive) !== archiveSha256)) {
    throw Error('锁定 Runtime 原件缺失或归档摘要不一致')
  }
  if (existsSync(archive)) {
    try {
      const inspect = hooks.runtimePreparation?.inspect ?? inspectImageArchive
      const archived = inspect(archive, imageId ? '' : expected.tag, arch)
      const problems = verifySharedRuntimeImage(archived, { id: imageId, arch, fingerprint: expected.fingerprint })
      if (!problems.length) {
        assertStandardRuntimeImage(programRoot, dataRoot, arch, { archive, id: imageId }, agentSource, hooks.runtimePreparation)
        return archived
      }
      for (const problem of problems) preparationWarning(problem, hooks)
    } catch (error) { throw new Error('现有标准镜像未通过严格校验，请重新准备：' + (error as Error).message) }
  }
  if (archiveSha256) throw Error('锁定 Runtime 原件未通过镜像身份校验')
}

export async function prepareRuntimeImage(programRoot: string, arch: Arch, archive: string, source?: string, hooks: AgentPackageHooks = {},
  dataRoot = process.env.HARNESS_PROGRAM_ROOT && resolve(process.env.HARNESS_PROGRAM_ROOT) === resolve(programRoot) ? process.env.HARNESS_ASSET_ROOT : undefined, imageId?: string, archiveSha256?: string) {
  if (!dataRoot) throw new Error('准备标准 Runtime 必须提供数据根，以核对所选业务智能体依赖')
  const agentSource = source?.startsWith('business:') ? source : undefined
  const archived = preparedRuntimeArchive(programRoot, dataRoot, arch, archive, agentSource, hooks, imageId, archiveSha256)
  if (archived) return archived
  const image = imageId ? inspectImage(imageId) : await prepareLocalRuntimeImage({ programRoot, dataRoot, arch, source }, hooks)
  assertStandardRuntimeImage(programRoot, dataRoot, arch, { id: imageId ?? image.id }, agentSource, hooks.runtimePreparation)
  hooks.onProgress?.({ stage: 'resources', message: '正在归档标准 Runtime 镜像' })
  mkdirSync(dirname(archive), { recursive: true })
  const staging = allocateDshWork(programRoot, 'program', 'runtime-archive', { destination: dirname(archive) })
  const partial = join(staging, 'runtime.tar')
  try {
    await agentCommand('docker', ['save', '-o', partial, image.id], { signal: hooks.signal })
    verifySavedImage(partial, image)
    hooks.signal?.throwIfAborted()
    renameSync(partial, archive)
  } finally { rmSync(staging, { recursive: true, force: true }) }
  return image
}

export function collectPnpm(executable: string, target: string) {
  const source = pnpmPackageRoot(executable)
  const pkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
  const entry = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.pnpm
  if (!entry || !existsSync(join(source, entry))) throw new Error(`pnpm 安装包 ${source} 缺少 package.json 声明的运行入口：${entry ?? '未声明'}`)
  copyTree(source, join(target, 'lib/node_modules/pnpm'))
  mkdirSync(join(target, 'bin'), { recursive: true })
  writeFileSync(join(target, 'bin/pnpm'), `#!/bin/sh\nexec node "$(dirname -- "$0")/../lib/node_modules/pnpm/${entry}" "$@"\n`, { mode: 0o755 })
}

/** LFX 的部署解释器独立于研发工具 Python；本机没有支持版本时在打包端获取便携运行时。 */
export async function selectRuntimePython(programRoot: string, arch: Arch, selected?: string, hooks: AgentPackageHooks = {}): Promise<string> {
  const lfx = lfxRuntimeDirectory(programRoot)
  let runtime: any
  try { runtime = JSON.parse(readFileSync(join(lfx, 'python-runtime.json'), 'utf8')) }
  catch (error) { preparationWarning(`Python 运行时声明无法读取：${error instanceof Error ? error.message : error}`, hooks) }
  const minimum = typeof runtime?.version === 'string' ? runtime.version.split('.').slice(0, 2).map(Number) : []
  let problem = ''
  const probe = (python: string): string | undefined => {
    try {
      const actual = JSON.parse(run(python, ['-c', 'import json,sys; print(json.dumps({"executable":sys.executable,"version":list(sys.version_info[:2])}))']))
      if (actual.version[0] < minimum[0] || actual.version[0] === minimum[0] && actual.version[1] < minimum[1]) preparationWarning(`部署 Python 实际版本为 ${actual.version.join('.')}，LFX 声明 ${minimum.join('.')}；继续使用当前解释器`, hooks)
      return actual.executable
    } catch (error) { problem = error instanceof Error ? error.message : '无法执行解释器' }
  }
  if (selected) {
    const python = probe(selected)
    if (!python) throw new Error(`部署配置中的 Python ${selected} 无法执行或读取运行信息（${problem}）；请确认配置中的解释器路径`)
    return python
  }
  for (const candidate of [minimum.length ? `python${minimum.join('.')}` : undefined, process.env.HEP_PYTHON, 'python3'].filter(Boolean)) {
    const python = probe(candidate!)
    if (python) return python
  }
  if (!runtime?.version || !runtime?.release) throw new Error('没有可执行的 Python，也没有可用于准备运行资源的 Python 发行声明')
  const cache = workspaceLocalPath(programRoot, 'python-runtimes', arch, runtime.version), executable = join(cache, 'bin/python3')
  if (existsSync(executable) && probe(executable)) return executable
  mkdirSync(dirname(cache), { recursive: true })
  const staging = allocateDshWork(programRoot, 'program', 'runtime-python', { destination: dirname(cache) })
  try {
    hooks.onProgress?.({ stage: 'resources', message: `正在打包机获取 Python ${runtime.version} 便携运行时` })
    const machine = arch === 'amd64' ? 'x86_64' : 'aarch64'
    const archive = join(staging, 'python.tar.gz')
    const name = `cpython-${runtime.version}+${runtime.release}-${machine}-unknown-linux-gnu-install_only_stripped.tar.gz`
    await downloadFile(`https://github.com/astral-sh/python-build-standalone/releases/download/${runtime.release}/${encodeURIComponent(name)}`, archive, { signal: hooks.signal })
    if (sha256File(archive) !== runtime.sha256[arch]) preparationWarning('下载的 Python 运行时摘要与声明不同，继续解包实际资源', hooks)
    await agentCommand('tar', ['-xzf', archive, '-C', staging, '--strip-components=1'], { signal: hooks.signal })
    rmSync(archive)
    if (!probe(join(staging, 'bin/python3'))) throw new Error('下载的 Python 运行时无法在当前打包机执行')
    replaceWorkspaceDirectory(programRoot, staging, cache)
    return join(cache, 'bin/python3')
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

/** 收集解释器及标准库；只携带额外共享库，始终使用目标系统 glibc。 */
export function collectPython(python: string, target: string): { version: string } {
  const info = JSON.parse(run(python, ['-c', 'import json,sys,sysconfig; print(json.dumps({"executable":sys.executable,"stdlib":sysconfig.get_path("stdlib"),"version":"%d.%d"%sys.version_info[:2]}))']))
  mkdirSync(join(target, 'bin'), { recursive: true })
  copyFileSync(realpathSync(info.executable), join(target, 'bin/python3'))
  const stdlib = join(target, 'lib', `python${info.version}`)
  copyTree(info.stdlib, stdlib, path => !['site-packages', 'dist-packages', '__pycache__', 'test', 'tests'].includes(basename(path)) && !basename(path).startsWith('config-'))
  const libraries = new Set<string>()
  const visit = (path: string) => {
    if (statSync(path).isDirectory()) { for (const file of readdirSync(path)) visit(join(path, file)); return }
    if (!/\.so(?:\.|$)/.test(path) && path !== info.executable) return
    for (const line of run('ldd', [path]).split('\n')) {
      const library = line.match(/=>\s+(\/\S+)/)?.[1]
      if (library && !isGlibcLibrary(library)) libraries.add(library)
    }
  }
  visit(info.executable)
  visit(info.stdlib)
  for (const library of libraries) copyFileSync(realpathSync(library), join(target, 'lib', basename(library)))
  return info
}

/** 标准镜像的业务依赖也是宿主编译的类型来源，不能用 DSH 自身依赖替代。 */
type StandardNodeImage = { id: string; arch: string; fingerprint?: string }
const standardNodeReceipt = (image: StandardNodeImage) => JSON.stringify({ imageId: image.id, arch: image.arch, fingerprint: image.fingerprint })

export function preparedStandardNodeResources(target: string, image: StandardNodeImage) {
  const receipt = join(target, 'image.json'), nodeModules = join(target, 'node_modules')
  if (existsSync(receipt) && readFileSync(receipt, 'utf8') === standardNodeReceipt(image) && existsSync(nodeModules)) {
    return { root: target, nodeModules }
  }
}

export async function prepareStandardNodeResources(input: { programRoot: string; arch: Arch; imageArchive?: string; target?: string; dataRoot?: string; imageId?: string; archiveSha256?: string }, hooks: AgentPackageHooks = {}) {
  const archive = input.imageArchive ?? workspaceLocalPath(input.programRoot, 'runtime-images', input.arch, 'dsh-runtime.tar')
  let image = await prepareRuntimeImage(input.programRoot, input.arch, archive, undefined, hooks, input.dataRoot, input.imageId, input.archiveSha256)
  const target = input.target ?? dirname(standardNodeModulesRoot(input.programRoot, input.arch))
  const identity = { id: image.id, arch: image.arch, fingerprint: image.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'] }
  const prepared = preparedStandardNodeResources(target, identity)
  if (prepared) return prepared
  let local
  try { local = inspectImage(image.id) } catch { /* 归档尚未导入当前打包机。 */ }
  if (!local) image = loadImageArchive(archive, { id: image.id, arch: input.arch })
  mkdirSync(dirname(target), { recursive: true })
  const staging = allocateDshWork(input.programRoot, 'program', 'standard-node', { destination: dirname(target) })
  try {
    hooks.onProgress?.({ stage: 'resources', message: '正在收集标准 Runtime 的精确 Node 依赖与类型' })
    const container = run('docker', ['create', '--network', 'none', '--entrypoint', 'true', image.id]).trim()
    try { await agentCommand('docker', ['cp', `${container}:/opt/dsh-standalone/dependencies/node_modules`, join(staging, 'node_modules')], { signal: hooks.signal }) }
    finally { run('docker', ['rm', container]) }
    writeFileSync(join(staging, 'image.json'), standardNodeReceipt(identity))
    replaceWorkspaceDirectory(input.programRoot, staging, target)
    return { root: target, nodeModules: join(target, 'node_modules') }
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

function copyPreparedPlatformLfx(input: { source: string; staging: string; arch: Arch; requirements: string; runtimeContract: string; validate: (python: string) => string | undefined }): string | undefined {
  const { source, staging } = input
  if (!input.requirements || !existsSync(join(source, 'bin/python3'))) return
  const target = join(staging, 'python')
  const marker = '.hep-requirements-sha256'
  try {
    const receipt = JSON.parse(readFileSync(join(dirname(source), 'prepared.json'), 'utf8'))
    if (![2, 3, 4].includes(receipt.format) || receipt.arch !== input.arch
      || receipt.contracts?.[0] !== input.requirements || receipt.contracts?.[1] !== sha256File(input.runtimeContract)
      || readFileSync(join(source, marker), 'utf8').trim() !== input.requirements) return
    if (input.validate(join(source, 'bin/python3'))) return
    copyTree(source, target)
    if (readFileSync(join(target, marker), 'utf8').trim() === input.requirements && !input.validate(join(target, 'bin/python3'))) return target
  } catch { /* 缓存缺损时重新装配。 */ }
  rmSync(target, { recursive: true, force: true })
}

const lfxPythonMetadata = `import json, platform, sys
from importlib.metadata import version, PackageNotFoundError
packages = {}
for name in sys.argv[1:]:
    try:
        packages[name] = version(name)
    except PackageNotFoundError:
        packages[name] = None
print(json.dumps({"version": platform.python_version(), "versionInfo": sys.version_info[:2],
                  "implementation": platform.python_implementation(), "machine": platform.machine(), "packages": packages}))`

function parseLfxPythonMetadata(output: string) {
  const { version, versionInfo, implementation, machine, packages } = JSON.parse(output) ?? {}
  if (typeof version !== 'string' || typeof implementation !== 'string' || typeof machine !== 'string'
    || !Array.isArray(versionInfo) || versionInfo.length !== 2 || !versionInfo.every(Number.isSafeInteger)
    || !packages || typeof packages !== 'object' || Array.isArray(packages)) throw new Error('LFX Python 元数据无效')
  return { version, versionInfo, implementation, machine, packages: packages as Record<string, unknown> }
}

/** 从所选解释器取原生事实，以程序锁核对环境后再验证模块装载。 */
export function validateLfxPython(python: string, pins: readonly (readonly [string, string])[],
  { minimum, locked }: { minimum: readonly number[]; locked?: { version: string; arch: Arch } }): string | undefined {
  const env = { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' }
  try {
    const result = run(python, ['-c', lfxPythonMetadata, ...pins.map(([name]) => name)], { env })
    const { version, versionInfo, implementation, machine, packages } = parseLfxPythonMetadata(result)

    if (locked) {
      const machines = locked.arch === 'amd64' ? ['x86_64', 'amd64'] : ['aarch64', 'arm64']
      if (implementation !== 'CPython' || version !== locked.version || !machines.includes(machine)) {
        return 'cached LFX Python does not match the declared version and architecture'
      }
    }
    if (minimum.length === 2) {
      if (!minimum.every(Number.isSafeInteger)) return `LFX Python 最低版本声明无效：${minimum.join('.')}`
      const [major, minor] = versionInfo
      const [minimumMajor, minimumMinor] = minimum
      if (major < minimumMajor || major === minimumMajor && minor < minimumMinor) {
        return `Python ${versionInfo.join('.')} is below required ${minimum.join('.')}`
      }
    }
    const problems = []
    for (const [name, wanted] of pins) {
      const actual = Object.hasOwn(packages, name) ? packages[name] : undefined
      if (actual !== null && typeof actual !== 'string') return 'LFX Python 依赖版本元数据无效'
      if (actual !== wanted) problems.push(`${name}==${wanted} (actual ${actual ?? 'missing'})`)
    }
    if (problems.length) return problems.join('; ')
    run(python, ['-c', 'import lfx,fastapi'], { env })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return message.match(/失败（退出码 [^）]+）(?:：[\s\S]*)?$/)?.[0] ?? message
  }
}

/** 研发准备和离线出包共用同一套 LFX 依赖装配。 */
export async function prepareLfxRuntime(input: { programRoot: string; arch: Arch; target?: string; python?: string; offline?: boolean; cachedAssetsDir?: string }, hooks: AgentPackageHooks = {}) {
  const lfx = lfxRuntimeDirectory(input.programRoot)
  const requirements = join(lfx, 'requirements.txt')
  const runtimeContract = join(lfx, 'python-runtime.json')
  const warnings: string[] = []
  const warn = (message: string) => { warnings.push(message); preparationWarning(message, hooks) }
  let contents = '', digest = ''
  try { contents = readFileSync(requirements, 'utf8'); digest = sha256File(requirements) }
  catch (error) { warn(`LFX 依赖声明无法读取：${error instanceof Error ? error.message : error}`) }
  const expected = contents.match(/^lfx==([^\s]+)$/m)?.[1]
  if (!expected) warn('LFX requirements.txt 没有声明固定版本；继续使用实际环境')
  let lockedVersion = '', minimum: number[] = []
  try {
    lockedVersion = JSON.parse(readFileSync(runtimeContract, 'utf8')).version
    minimum = lockedVersion.split('.').slice(0, 2).map(Number)
  }
  catch (error) { warn(`LFX Python 版本声明无法读取：${error instanceof Error ? error.message : error}`) }
  const validate = (python: string, locked = false): string | undefined => {
    try {
      const pins = contents.split(/\r?\n/).filter(line => line.trim() && !line.trimStart().startsWith('#')).map(line => {
        const match = line.trim().match(/^([A-Za-z0-9_.-]+)==([^\s;#]+)$/)
        if (!match) throw new Error(`无法核对外部 LFX 环境的依赖声明：${line.trim()}`)
        return [match[1], match[2]] as const
      })
      return validateLfxPython(python, pins, { minimum, locked: locked ? { version: lockedVersion, arch: input.arch } : undefined })
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
  const prepared = (python: string): boolean => {
    const root = dirname(dirname(python)), marker = join(root, '.hep-requirements-sha256')
    try {
      if (existsSync(marker)) return readFileSync(marker, 'utf8').trim() === digest
      // 旧打包资源已有真实依赖来源记录；不通过写入新 marker 冒充重新装配。
      const provenance = join(dirname(root), 'prepared.json')
      if (basename(root) !== 'python' || !existsSync(provenance)) return false
      const value = JSON.parse(readFileSync(provenance, 'utf8'))
      return value.format === 2 && value.arch === input.arch && value.contracts?.[0] === digest
    } catch { return false }
  }
  const reuse = (python: string) => {
    const problem = validate(python)
    if (problem) warn(`现有 LFX 环境与依赖声明不同：${problem}；继续使用，保留原环境`)
    const marker = join(dirname(dirname(python)), '.hep-requirements-sha256')
    if (existsSync(marker) && !prepared(python)) warn('现有 LFX 依赖摘要与声明不同；继续使用，保留原标记')
    return { python, warnings }
  }
  const selected = !input.target && process.env.HEP_LFX_PYTHON
  const managed = ['.hep/toolchain/installed/python', `.hep/state/lfx-runtime/${input.arch}/python`, `.hep/state/deploy-platform-assets/${input.arch}/python`]
    .map(path => join(input.programRoot, path))
  const selectedRoot = selected ? dirname(dirname(selected)) : undefined
  const selectedManaged = Boolean(selected && managed.some(path => join(path, 'bin/python3') === join(selected, '.')))
  if (selected && existsSync(selected)) return reuse(selected)
  if (selected) warn(`所选 LFX 解释器不存在：${selected}；继续准备缺少的运行资源`)
  const target = input.target ?? (selectedManaged ? selectedRoot! : workspaceLocalPath(input.programRoot, 'lfx-runtime', input.arch, 'python'))
  const executable = join(target, 'bin/python3')
  if (existsSync(executable)) return reuse(executable)
  if (input.offline) throw new Error(`离线资源缺少与当前 requirements SHA ${digest} 对应的 LFX 环境：${executable}；请在准备机执行 ./packages/tooling/hep-deploy/platform-support/hep platform prepare 或重新生成完整安装包`)
  mkdirSync(dirname(target), { recursive: true })
  const staging = allocateDshWork(input.programRoot, 'program', 'lfx-runtime', { destination: dirname(target) })
  try {
    const cacheSource = input.target && !input.python && input.cachedAssetsDir ? join(input.cachedAssetsDir, 'python') : undefined
    const cached = cacheSource && copyPreparedPlatformLfx({ source: cacheSource, staging, arch: input.arch, requirements: digest, runtimeContract, validate: python => validate(python, true) })
    if (cached) {
      hooks.onProgress?.({ stage: 'resources', message: '正在复用已校验的 LFX 离线运行资源' })
      replaceWorkspaceDirectory(input.programRoot, cached, target)
      return { python: executable, warnings }
    }
    const python = await selectRuntimePython(input.programRoot, input.arch, input.python, hooks)
    const source = managed.find(root => join(root, 'bin/python3') === join(python, '.') && root !== cacheSource)
    if (source) {
      const problem = validate(python)
      if (problem) warn(`已有 LFX 资源与依赖声明不同：${problem}；继续收集实际环境`)
      hooks.onProgress?.({ stage: 'resources', message: '正在复用已有 LFX 运行资源' })
      copyTree(source, staging)
    } else {
      collectPython(python, staging)
      const environment = { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined, PYTHONNOUSERSITE: '1' }
      const packages = JSON.parse(run(join(staging, 'bin/python3'), ['-c', 'import json,os,sysconfig; print(json.dumps(os.path.realpath(sysconfig.get_path("purelib"))))'], { env: environment }))
      if (!isSubpath(realpathSync(staging), packages)) throw new Error(`Python 依赖目录不在装配环境内：${packages}；原有环境保留`)
      const installer = join(staging, '.installer')
      let installPython = python
      try {
        try { run(python, ['-m', 'pip', '--version'], { env: environment }) }
        catch {
          hooks.onProgress?.({ stage: 'resources', message: '正在准备隔离的 Python 依赖安装环境' })
          await agentCommand(python, ['-m', 'venv', installer], { signal: hooks.signal, env: environment, capture: false })
          installPython = join(installer, 'bin/python3')
        }
        hooks.onProgress?.({ stage: 'resources', message: '正在准备锁定 LFX Python 依赖' })
        await agentCommand(installPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '--target', packages, '-r', requirements], { signal: hooks.signal, env: environment, capture: false })
      } finally { rmSync(installer, { recursive: true, force: true }) }
    }
    const problem = validate(join(staging, 'bin/python3'))
    if (problem) warn(`LFX ${expected} 装配环境与依赖声明不同：${problem}；继续使用实际环境`)
    else if (digest) writeFileSync(join(staging, '.hep-requirements-sha256'), digest)
    replaceWorkspaceDirectory(input.programRoot, staging, target)
    return { python: executable, warnings }
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

/** 运行时刷新保留单独准备的知识和 PostgreSQL 镜像，失败时恢复旧资源目录。 */
export function replacePlatformResources(programRoot: string, assetsDir: string, staging: string): void {
  for (const resource of ['knowledge', 'postgres-image.tar']) {
    const source = join(assetsDir, resource)
    if (existsSync(source)) copyTree(source, join(staging, resource))
  }
  replaceWorkspaceDirectory(programRoot, staging, assetsDir)
}

/** 准备完整平台依赖，不改变源码工作树或运行中的管理 HOME。 */
type PlatformResources = { programRoot: string; dataRoot: string; arch: Arch; assetsDir: string; imageArchive: string;
  python?: string; imageId?: string; archiveSha256?: string }

function verifyPlatformDependencyAssets(programRoot: string, home: string, assets: string) {
  assertOfflineProgramDependencies(programRoot, join(assets, 'program'))
  assertOfflineManagerProfileDependencies(home, assets)
  offlineManagerSkillModules(home, assets)
}

function reusePlatformResources(programRoot: string, home: string, assets: string, arch: Arch, receipt: () => string, hooks: AgentPackageHooks) {
  const ready = join(assets, 'prepared.json')
  if (!existsSync(ready) || readFileSync(ready, 'utf8') !== receipt()) return false
  try {
    assertDshNativePrebuilds(join(assets, 'dsh'), arch, { load: true })
    verifyPlatformDependencyAssets(programRoot, home, assets)
    return true
  } catch (error) {
    preparationWarning(`已准备的程序依赖缺损，正在刷新：${(error as Error).message}`, hooks)
    return false
  }
}

function verifyPreparedPlatformResources(input: PlatformResources, home: string) {
  const { assetsDir, programRoot, dataRoot, imageArchive, arch, imageId } = input
  const required = ['node', 'pnpm', 'python', 'dsh', 'standard-node/node_modules',
    'program/packages/tooling/hep-deploy/platform-support/plugin/node_modules', 'program/apps/web/dsh-adapter/node_modules']
  if (!required.every(path => existsSync(join(assetsDir, path)))) {
    throw Error('完整平台依赖须在目标架构的打包机准备；跨架构请导入已准备的 assetsDir')
  }
  assertPackagedNativePnpm(programRoot, join(assetsDir, 'pnpm'))
  assertDshNativePrebuilds(join(assetsDir, 'dsh'), arch)
  verifyPlatformDependencyAssets(programRoot, home, assetsDir)
  assertStandardRuntimeImage(programRoot, dataRoot, arch, { archive: imageArchive, id: imageId })
}

function worktreeDependencyStore(programRoot: string) {
  try {
    const common = run('git', ['-C', programRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 5_000 }).trim()
    if (!isAbsolute(common) || basename(common) !== '.git' || !lstatSync(common).isDirectory()) return
    const primary = dirname(realpathSync(common))
    if (primary === programRoot || basename(primary) !== basename(programRoot)) return
    return ensureDirectory(dirname(primary), join(basename(primary), '.tmp/cache/dependencies/pnpm'))
  } catch { /* 普通检出和已安装目录使用自己登记的依赖缓存。 */ }
}

async function installManagerSkillDependencies(source: string, staging: string, pnpm: string,
  environment: NodeJS.ProcessEnv, hooks: AgentPackageHooks) {
  const target = join(staging, managerSkillAssets)
  for (const name of programDependencyContracts) copyTree(join(source, name), join(target, name))
  const store = (await agentCommand(pnpm, ['store', 'path'], { cwd: target, signal: hooks.signal, env: environment })).trim()
  if (!isAbsolute(store) || /[\r\n]/.test(store)) throw new Error('管理助手 Skill 的 pnpm 缓存目录无效')
  await agentCommand(pnpm, ['install', '--frozen-lockfile', '--prod', '--ignore-scripts', '--store-dir', store],
    { signal: hooks.signal, cwd: target, capture: false, env: environment })
}

async function installPlatformResourcePackages(
  { programRoot, profile, skill, staging, buildPnpm, nativePnpm }: {
    programRoot: string; profile: string; skill?: string; staging: string; buildPnpm: string; nativePnpm: string
  }, hooks: AgentPackageHooks) {
  hooks.onProgress?.({ stage: 'resources', message: '正在打包机准备平台和管理 Profile 的 Node 依赖' })
  const store = worktreeDependencyStore(programRoot)
  const dependencyEnvironment = { ...process.env, ...(process.env.HEP_OFFLINE === '1' ? { npm_config_offline: 'true' } : {}),
    ...(store && { pnpm_config_store_dir: store }) }
  if (store) hooks.onProgress?.({ stage: 'resources', message: '使用同一程序仓的 pnpm 内容存储' })
  // Profile 的生命周期子进程也应通过统一具名转发器使用原生版本。
  const profileNode = process.env.HEP_NODE || process.execPath
  const profileEnvironment = { ...dependencyEnvironment, HEP_NODE: profileNode, HEP_PNPM: nativePnpm,
    PATH: [join(programRoot, 'packages/tooling/hep-deploy/platform-support/bin'), dirname(profileNode), process.env.PATH ?? ''].join(delimiter),
    npm_config_manage_package_manager_versions: 'false' }
  for (const [pnpm, environment, source, target, installOptions] of [
    ...programDependencyProjects.map(directory => [buildPnpm, dependencyEnvironment, join(programRoot, directory), join(staging, 'program', directory), ['--frozen-lockfile', '--prod=false']] as const),
    [nativePnpm, profileEnvironment, profile, join(staging, managerProfileAssets), [existsSync(join(profile, 'pnpm-lock.yaml')) ? '--frozen-lockfile' : '--no-frozen-lockfile']] as const,
  ]) {
    for (const name of projectDependencyFiles(source)) if (existsSync(join(source, name))) copyTree(join(source, name), join(target, name))
    await agentCommand(pnpm, ['install', ...installOptions], { signal: hooks.signal, cwd: target, capture: false, env: environment })
  }
  if (skill) await installManagerSkillDependencies(skill, staging, buildPnpm, profileEnvironment, hooks)
  for (const name of [managementHostBundle.package, legacyManagementHostBundle.package, '@ai-agent-harness/harness-platform']) {
    rmSync(join(staging, managerProfileAssets, 'node_modules', name), { force: true })
  }
}

export async function preparePlatformResources(input: PlatformResources, hooks: AgentPackageHooks = {}) {
  const { programRoot, dataRoot, assetsDir, imageArchive } = input
  const home = managerHomeSource(dataRoot), profile = join(home, managerProfileProject)
  const skill = managerSkillDependencySource(home)
  const hostArch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const nativePnpm = input.arch === hostArch ? await prepareNativePnpm(programRoot) : undefined
  await preparePlatformBusinessBuilds(dataRoot, hooks)
  await prepareDockerResources(input.arch, workspaceLocalPath(programRoot, 'docker-resources', input.arch), hooks)
  if (!nativePnpm) return verifyPreparedPlatformResources(input, home)
  const buildPnpm = process.env.HEP_PNPM || nativePnpm
  const python = await selectRuntimePython(programRoot, input.arch, input.python, hooks)
  let image = await prepareRuntimeImage(programRoot, input.arch, imageArchive, undefined, hooks, dataRoot, input.imageId, input.archiveSha256)
  const standardNode = await prepareStandardNodeResources({ programRoot, arch: input.arch, imageArchive, target: join(assetsDir, 'standard-node'), dataRoot,
    imageId: input.imageId, archiveSha256: input.archiveSha256 }, hooks)
  const lfx = lfxRuntimeDirectory(programRoot)
  const requirements = join(lfx, 'requirements.txt')
  const dependencyRoots = [...programDependencyProjects.map(directory => join(programRoot, directory)), profile, ...(skill ? [skill] : [])]
  const contracts = [requirements, join(lfx, 'python-runtime.json'),
    ...dependencyRoots.flatMap(source => projectDependencyFiles(source).map(file => join(source, file)))].filter(existsSync)
  const pnpmDigest = (executable: string) => sha256File(join(pnpmPackageRoot(executable), 'package.json'))
  const digest = () => JSON.stringify({ format: 4, arch: input.arch, image: image.id, python, node: process.version,
    pnpm: pnpmDigest(nativePnpm), buildPnpm: pnpmDigest(buildPnpm), contracts: contracts.map(file => sha256File(file)) })
  if (reusePlatformResources(programRoot, home, assetsDir, input.arch, digest, hooks)) return
  mkdirSync(dirname(assetsDir), { recursive: true })
  const staging = allocateDshWork(programRoot, 'program', 'platform-resources', { destination: dirname(assetsDir) })
  try {
    hooks.onProgress?.({ stage: 'resources', message: '正在收集 Node、pnpm 和 Python 离线运行时' })
    mkdirSync(join(staging, 'node/bin'), { recursive: true })
    copyFileSync(process.execPath, join(staging, 'node/bin/node'))
    collectPnpm(nativePnpm, join(staging, 'pnpm'))
    await prepareLfxRuntime({ programRoot, arch: input.arch, python: input.python && python, target: join(staging, 'python'), cachedAssetsDir: assetsDir }, hooks)
    copyTree(standardNode.root, join(staging, 'standard-node'))
    hooks.onProgress?.({ stage: 'resources', message: '正在收集标准镜像中的锁定 DSH' })
    let localImage
    try { localImage = inspectImage(image.id) } catch { /* 离线归档尚未导入。 */ }
    if (localImage?.id !== image.id) image = loadImageArchive(imageArchive, { id: image.id, arch: input.arch })
    const container = run('docker', ['create', '--network', 'none', '--entrypoint', 'true', image.id]).trim()
    try { await agentCommand('docker', ['cp', `${container}:/opt/dsh`, join(staging, 'dsh')], { signal: hooks.signal }) }
    finally { run('docker', ['rm', container]) }
    assertDshNativePrebuilds(join(staging, 'dsh'), input.arch, { load: true })
    await installPlatformResourcePackages({ programRoot, profile, skill, staging, buildPnpm, nativePnpm }, hooks)
    verifyPlatformDependencyAssets(programRoot, home, staging)
    writeFileSync(join(staging, 'prepared.json'), digest())
    replacePlatformResources(programRoot, assetsDir, staging)
  } finally { rmSync(staging, { recursive: true, force: true }) }
}
