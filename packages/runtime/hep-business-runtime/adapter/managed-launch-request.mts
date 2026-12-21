import { readFileSync } from 'node:fs'
import { parseStrictJson } from '../../../host/hep-context/contracts/strict-json.ts'
import { validAccessProtocol } from '../../../host/hep-business-control/contracts/gateway-https.ts'

type Input = {
  analysis?: string | null; pluginModules?: string | null; businessFile?: string | null; feedbackMode?: boolean;
  accessMode?: string | null; accessProtocol?: string | null; identityMode?: string | null; providerBindings?: string | null; providerDigest?: string | null;
  migrateHome?: boolean; lanAccess?: boolean; unsafeNoAuth?: boolean; trustedHost?: string | null;
}

export function validateTrustedHost(value?: string | null) {
  if (value == null) return
  const host = /^[A-Za-z0-9][A-Za-z0-9.-]*(?::([1-9][0-9]{0,4}))?$/.exec(value)
  if (!host || host[0] !== value || Number(host[1] ?? 0) > 65535) throw new Error('--trusted-host 必须是有效的 HOST 或 HOST:PORT，不含协议、路径或通配符')
}

function parseProviderBindings(raw?: string | null) {
  if (!raw) return null
  const keys = ['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization']
  const error = '业务实例提供方绑定无效'
  let bindings: Record<string, unknown>
  try { bindings = parseStrictJson(raw, 'provider-bindings') }
  catch { throw new Error(error) }
  if (Object.entries(bindings).some(([key, value]) => !keys.includes(key) || value !== null && (typeof value !== 'string' || value.trim() !== value || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)))) {
    throw new Error(error)
  }
  return bindings
}

function validateRequestedAccess({ analysis, pluginModules, lanAccess, unsafeNoAuth, businessFile, feedbackMode }: Input) {
  if (pluginModules) throw new Error('实例必须使用标准 Runtime 镜像内的依赖，不支持宿主 --plugin-node-modules')
  if (analysis && lanAccess) throw new Error('归因实例只允许监听 127.0.0.1，不能启用 --lan-access')
  if (analysis && unsafeNoAuth) throw new Error('归因实例不能启用 --unsafe-no-auth')
  if (feedbackMode && !businessFile) throw new Error('评测反馈模式仅用于网关内的开发调试实例')
}

export function prepareManagedLaunchRequest(input: Input) {
  validateRequestedAccess(input)
  const { businessFile, analysis, accessMode, accessProtocol, identityMode, providerDigest, feedbackMode, migrateHome, lanAccess, unsafeNoAuth, trustedHost } = input
  const providerBindings = parseProviderBindings(input.providerBindings)
  if (providerDigest && (!businessFile || !providerBindings || !Object.keys(providerBindings).length || providerDigest.length !== 71 || !/^sha256:[a-f0-9]{64}$/.test(providerDigest))) {
    throw new Error('业务实例提供方预览摘要无效')
  }
  if (!businessFile && providerBindings !== null) throw new Error('只能为业务网关实例选择提供方绑定')
  if ((accessMode || identityMode) && (!businessFile || !accessMode || !identityMode)) throw new Error('创建访问方式与身份阶段必须同时提供，且仅用于业务控制模式')
  if (accessProtocol != null && (!businessFile || !validAccessProtocol(accessProtocol))) throw new Error('只有业务网关实例可选择 HTTP 或仅 HTTPS')
  if (businessFile && (analysis || migrateHome || lanAccess || unsafeNoAuth)) throw new Error('业务控制模式不能与归因、HOME 迁移、LAN 直连或免认证开关并用')
  validateTrustedHost(trustedHost)
  const direct = !analysis && !businessFile
  return { businessFile, feedbackMode, accessMode, identityMode, providerBindings, providerDigest,
    lanAccess: direct, unsafeNoAuth: direct, skipTestingNotice: !analysis }
}

if (import.meta.main) {
  try { console.log(JSON.stringify(prepareManagedLaunchRequest(JSON.parse(readFileSync(0, 'utf8'))))) }
  catch (error) {
    console.error('DSH_LAUNCH_REQUEST_ERROR:' + (error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
  }
}
