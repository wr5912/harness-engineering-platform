import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { accessSync, constants, existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { execFile, spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { inspectDataRoot } from './data.mts'
import { managedState, ownsPort, platformAddressFromEnvironment, waitForPlatformModuleReadiness } from './platform-lifecycle.mts'
import { checkManagerSkillProfile } from './manager-skill-profile.mts'
import { loadEnvironment } from '../../host/hep-context/contracts/environment.ts'
import { managerWorkspaceRoot, workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'
import { sha256File, type FileEntry, type Manifest } from './manifest.mts'
import { gatewayHttps, gatewayHttpsOrigin } from '../../host/hep-business-control/contracts/gateway-https.ts'
import { gatewayHttpsStatus } from '../../host/hep-business-control/contracts/gateway-https-control.ts'
import type { BusinessGatewayConfig } from '../../host/hep-business-control/contracts/contract.ts'
import { validateBusinessGateway } from '../../host/hep-business-control/contracts/configuration.ts'
import { effectiveBusinessAccess } from '../../host/hep-instances/contracts/business-access.ts'
import { resolveBusinessSecretFile } from '../../host/hep-business-control/contracts/secret-file.ts'
import { businessHttpsSummary, checkRunningBusinessEntries } from './business-readiness.mts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { imageSourceWarnings } from './image.mts'
import { bundlePaths } from './bundle-layout.mts'
import { verifyFrozenLfxDirectories } from '../../host/hep-mcp/contracts/lfx-frozen-assets.ts'

export interface DeploymentCheck {
  id: string
  status: 'ok' | 'missing' | 'mismatch'
  detail: string
  paths?: string[]
}

export interface VerifyOptions {
  prefix: string
  dataRoot: string
  url?: string
}

/** 安装器尚未进入目标运行环境，在线核验必须通过目标的正式入口。 */
export async function verifyInstalledDeployment(options: VerifyOptions): Promise<{ checks: DeploymentCheck[]; onlineVerified: boolean; ok: boolean }> {
  const launcher = join(resolve(options.prefix), 'packages/tooling/hep-deploy/platform-support/dsh-deploy')
  try {
    const { stdout } = await promisify(execFile)(launcher, ['verify', '--prefix', resolve(options.prefix),
      '--data-root', resolve(options.dataRoot), ...(options.url ? ['--url', options.url] : []), '--json'], {
      env: { ...process.env, HARNESS_ASSET_ROOT: resolve(options.dataRoot) }, timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    })
    return JSON.parse(stdout)
  } catch (error) {
    const result = error as Error & { stdout?: string; stderr?: string }
    // verify 的非零退出码也可能带有完整的逐项核验结果。
    if (result.stdout) {
      try {
        const report = JSON.parse(result.stdout)
        if (report.ok === false && Array.isArray(report.checks)) return report
      } catch {}
    }
    throw new Error(`部署核验入口 ${launcher} 执行失败：${result.stderr?.trim() || result.message}`)
  }
}

function verifyProgramFile(prefix: string, entry: FileEntry) {
  const path = join(prefix, entry.path.slice(bundlePaths.program.length + 1))
  const stat = lstatSync(path)
  if (entry.type === 'symlink') {
    if (!stat.isSymbolicLink() || readlinkSync(path) !== entry.target) throw new Error(`程序链接不符：${entry.path}`)
    return
  }
  if (!stat.isFile() || sha256File(path) !== entry.sha256 || (entry.mode !== undefined && (stat.mode & 0o777) !== entry.mode)) {
    throw new Error(`程序文件摘要或权限不符：${entry.path}`)
  }
}

function verifyImageSource(prefix: string, manifest: Manifest, checks: DeploymentCheck[]) {
  if (!manifest.image) return
  try {
    const warnings = imageSourceWarnings(prefix, manifest.package.arch, manifest.image)
    const identity = manifest.image.id ?? manifest.image.tag ?? '标准 Runtime'
    checks.push({ id: 'standard-runtime-source', status: warnings.length ? 'mismatch' : 'ok', detail: warnings.length ? warnings.join('；') : `${identity}，安装后的构建输入与镜像记录一致` })
  } catch (error) {
    checks.push({ id: 'standard-runtime-source', status: 'mismatch', detail: error instanceof Error ? error.message : String(error) })
  }
}

function verifyInstalledProgram(prefix: string, checks: DeploymentCheck[]) {
  try {
    const manifest = JSON.parse(readFileSync(workspaceLocalPath(prefix, 'installation.json'), 'utf8')) as Manifest
    const programFiles = manifest.files.filter(entry => entry.path.startsWith(bundlePaths.program + '/'))
    if (!programFiles.length) throw new Error(`安装清单缺少 ${bundlePaths.program}/ 程序文件`)
    for (const entry of programFiles) verifyProgramFile(prefix, entry)
    checks.push({ id: 'program-integrity', status: 'ok', detail: `安装来源 ${manifest.package.commit}` })
    verifyImageSource(prefix, manifest, checks)
  } catch (error) { checks.push({ id: 'program-integrity', status: 'mismatch', detail: error instanceof Error ? error.message : '缺少安装清单' }) }
}

function verifyBusinessGatewayConfiguration(prefix: string, dataRoot: string, checks: DeploymentCheck[]) {
  try {
    const address = platformAddressFromEnvironment(dataRoot, loadEnvironment({ root: prefix }))
    const access = effectiveBusinessAccess(dataRoot, JSON.parse(readFileSync(join(dataRoot, 'config/business-access.json'), 'utf8')),
      { recoverInstances: false, platform: { host: address.host, entry: address.publicUrl } })
    if (access.schemaVersion !== 1 || access.enabled !== true) throw new Error('业务网关未启用；业务实例不能创建为直连实例')
    validateBusinessGateway(access.gateway)
    const https = gatewayHttps(access.gateway.https)
    if (!https && access.gateway.instances.some((row: { accessProtocol?: string }) => row.accessProtocol === 'https-only')) {
      throw new Error('已有仅 HTTPS 实例，业务网关缺少 HTTPS 配置')
    }
    const tls = https ? `HTTPS 已配置 ${gatewayHttpsOrigin(https).origin}（${https.issuer.kind}）` : 'HTTPS 未配置'
    const published = access.gateway.instances.some((item: { identityMode?: string }) => item.identityMode !== 'development')
    if (published && (!access.gateway.sharedSecretFile || readFileSync(resolveBusinessSecretFile(dataRoot, access.gateway.sharedSecretFile)).length < 32)) throw new Error('已发布实例的业务网关本地共享密钥无效')
    checks.push({ id: 'business-gateway', status: 'ok', detail: `网关配置完整${published ? '，已核对发布签名密钥' : '，开发模式无需签名密钥'}，入口 ${access.gateway.publicOrigin}，${tls}；监听状态需启动后核对` })
  } catch (error) {
    checks.push({ id: 'business-gateway', status: 'mismatch', detail: error instanceof Error ? error.message : '业务网关配置无效' })
  }
}

async function verifyOnlineHttps(dataRoot: string, gateway: BusinessGatewayConfig, pid: number) {
  const settings = gatewayHttps(gateway.https)
  const result = await gatewayHttpsStatus(dataRoot, settings)
  const summary = businessHttpsSummary(result)
  const required = gateway.instances.some(row => row.accessProtocol === 'https-only')
  if (!required && ['unconfigured', 'awaiting-creation'].includes(result.state)) return summary
  if (!settings || result.state !== 'ready') throw new Error(summary)
  if (!ownsPort(pid, gateway.host, settings.listenPort)) throw new Error('HTTPS 监听端口不属于当前平台进程')
  return summary
}

async function verifyOnlineWorkspace(prefix: string, dataRoot: string, url: string, checks: DeploymentCheck[]) {
  try {
    const state = managedState(dataRoot, prefix)
    if (!state || ![state.url, state.publicUrl].includes(new URL(url).href) || !ownsPort(state.pid, state.host, state.port)) throw new Error('地址未对应当前程序和数据根的受管监听进程')
    const account = JSON.parse(readFileSync(workspaceLocalPath(dataRoot, 'credentials/admin.json'), 'utf8'))
    const endpoint = account.schemaVersion === 2 ? state.url : url
    const request = { redirect: 'manual' as const, signal: AbortSignal.timeout(10_000) }
    const login = await fetch(new URL('login', endpoint), { ...request, method: 'POST', headers: { origin: new URL(endpoint).origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: account.username, password: account.password }) })
    const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    if (login.status !== 303 || !cookie) throw new Error('平台密码登录未成功')
    const response = await fetch(new URL('harness-platform/inventory', endpoint), { ...request, method: 'POST', headers: { origin: new URL(endpoint).origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'deployment-verify', method: 'inventory', payload: {} }) })
    if (response.status !== 200) throw new Error(`清单 RPC 返回 ${response.status}`)
    const inventory = (await response.json() as any)?.result?.value
    const identity = workspaceIdentity(dataRoot)
    if (inventory?.root !== dataRoot || inventory?.workspace?.id !== identity.id || inventory?.workspace?.root !== dataRoot) throw new Error('清单 RPC 的工作区身份不符')
    checks.push({ id: 'online-workspace', status: 'ok', detail: `${identity.id}，PID ${state.pid}，密码登录及 inventory RPC 通过` })
    return state
  } catch (error) {
    checks.push({ id: 'online-workspace', status: 'mismatch', detail: error instanceof Error ? error.message : '在线核验失败' })
  }
}

async function verifyOnlineDeployment(prefix: string, dataRoot: string, url: string, checks: DeploymentCheck[]) {
  const onlineState = await verifyOnlineWorkspace(prefix, dataRoot, url, checks)
  try {
    if (!onlineState) throw new Error('平台在线归属尚未通过核对')
    await waitForPlatformModuleReadiness(onlineState, 1500)
    checks.push({ id: 'online-platform-modules', status: 'ok', detail: '受管平台模块已就绪' })
  } catch (error) {
    checks.push({ id: 'online-platform-modules', status: 'mismatch', detail: error instanceof Error ? error.message : '平台模块就绪核验失败' })
  }
  try {
    const state = managedState(dataRoot, prefix)
    if (!state) throw new Error('平台进程未运行')
    const access = effectiveBusinessAccess(dataRoot, JSON.parse(readFileSync(join(dataRoot, 'config/business-access.json'), 'utf8')),
      { platform: { host: state.host, entry: state.publicUrl ?? state.url } })
    if (checks.find(check => check.id === 'business-gateway')?.status !== 'ok'
      || !ownsPort(state.pid, access.gateway.host, access.gateway.port)) throw new Error('业务网关未由当前平台进程监听，请核对网关配置和启动日志')
    const https = await verifyOnlineHttps(dataRoot, access.gateway, state.pid)
    checks.push({ id: 'online-business-gateway', status: 'ok', detail: `PID ${state.pid} 已监听业务网关 ${access.gateway.host}:${access.gateway.port}，${https}` })
  } catch (error) {
    checks.push({ id: 'online-business-gateway', status: 'mismatch', detail: error instanceof Error ? error.message : '业务网关监听核验失败' })
  }
  try {
    if (!['online-workspace', 'online-business-gateway'].every(id => checks.find(check => check.id === id)?.status === 'ok')) throw new Error('平台与业务网关归属尚未通过核对，未执行实例入口检查')
    const entries = await checkRunningBusinessEntries(prefix, dataRoot)
    const failed = entries.filter(entry => !entry.ready)
    checks.push({ id: 'online-business-instances', status: failed.length ? 'mismatch' : 'ok',
      detail: failed.length ? failed.map(entry => `${entry.name}：${entry.detail}`).join('；') : `已核对 ${entries.length} 个运行中业务实例的网页入口与接入版本` })
  } catch (error) { checks.push({ id: 'online-business-instances', status: 'mismatch', detail: `运行中业务实例入口检查失败：${error instanceof Error ? error.message : error}` }) }
}

function profileSkillCheck(home: string, skills: number): DeploymentCheck {
  const profile = join(home, 'profiles', 'harness-platform', 'harness-platform.patch.yml')
  if (!existsSync(profile)) return { id: 'profile', status: 'missing', detail: profile }
  try {
    checkManagerSkillProfile(home)
    if (!skills) throw new Error(`管理 HOME 缺少原生 Skill 包：${join(home, 'skills')}`)
    return { id: 'profile-skills', status: 'ok', detail: `${skills} 个原生 Skill 包，配置保留默认发现根` }
  } catch (error) {
    return { id: 'profile-skills', status: 'mismatch', detail: error instanceof Error ? error.message : String(error) }
  }
}

function managerWorkspaceCheck(home: string, dataRoot: string): DeploymentCheck {
  const storage = join(home, 'storages', 'workspace.json')
  if (!existsSync(storage)) return { id: 'default-workspace', status: 'missing', detail: storage }
  const value = JSON.parse(readFileSync(storage, 'utf8')) as any
  // defaultWorkspaceId 仅标记原生首次使用；原生会话绑定管理工作区。
  const expected = managerWorkspaceRoot(dataRoot)
  const ids = value?.global?.workspaceIds
  const path = Array.isArray(ids) && ids.length === 1 ? value?.tables?.workspaces?.[ids[0]]?.path : undefined
  return {
    id: 'default-workspace',
    status: typeof path === 'string' && resolve(path) === expected ? 'ok' : 'mismatch',
    detail: typeof path === 'string' ? path : `原生工作区登记未唯一绑定到 ${expected}`,
  }
}

function platformLauncherCheck(prefix: string, dataRoot: string): DeploymentCheck {
  const launcher = join(prefix, 'packages/tooling/hep-deploy/platform-support', 'dsh-platform')
  try {
    accessSync(launcher, constants.X_OK)
    const result = spawnSync(launcher, ['start', '--dry-run'], { env: { ...process.env, HARNESS_ASSET_ROOT: dataRoot }, encoding: 'utf8', timeout: 30_000 })
    if (result.status !== 0) throw new Error('启动预检失败；请单独执行 start --dry-run 查看原因')
    const preview = JSON.parse(result.stdout)
    if (preview.mode === 'initialization' || preview.asset_root !== dataRoot || preview.repository !== prefix) throw new Error('启动预检的程序或工作区身份不符')
    return { id: 'runtime', status: 'ok', detail: `DSH ${preview.dsh_version}，只读启动预检通过` }
  } catch (error) {
    return { id: 'runtime', status: 'missing', detail: error instanceof Error ? error.message : '启动入口不可执行' }
  }
}

export async function verifyDeployment(options: VerifyOptions): Promise<{ checks: DeploymentCheck[]; onlineVerified: boolean; ok: boolean }> {
  const prefix = resolve(options.prefix)
  const dataRoot = resolve(options.dataRoot)
  const checks: DeploymentCheck[] = []
  verifyInstalledProgram(prefix, checks)
  const data = inspectDataRoot(dataRoot)
  try {
    const paths = verifyFrozenLfxDirectories(dataRoot)
    checks.push({ id: 'frozen-lfx-sources', status: 'ok', paths, detail: `已核对 ${paths.length} 个冻结组合源制品` })
  } catch (error) {
    checks.push({ id: 'frozen-lfx-sources', status: 'mismatch', detail: error instanceof Error ? error.message : String(error) })
  }
  verifyBusinessGatewayConfiguration(prefix, dataRoot, checks)
  checks.push({
    id: 'workspace-assets',
    status: data.missing.length === 0 ? 'ok' : 'missing',
    detail: data.missing.length === 0 ? `${data.skills} skills, ${data.workspaceId}` : `缺少 ${data.missing.join('、')}`,
  })
  const home = managerHome(dataRoot)
  checks.push(profileSkillCheck(home, data.skills), managerWorkspaceCheck(home, dataRoot), platformLauncherCheck(prefix, dataRoot))
  if (options.url) await verifyOnlineDeployment(prefix, dataRoot, options.url, checks)
  return { checks, onlineVerified: Boolean(options.url && ['online-workspace', 'online-platform-modules', 'online-business-gateway', 'online-business-instances'].every(id => checks.find(check => check.id === id)?.status === 'ok')), ok: checks.every(check => check.status === 'ok') }
}
