import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import { isAbsolute, join } from 'node:path'

export type EnvScope = 'platform' | 'shared' | 'instance'
export type EnvScalar = string | number | boolean
type Kind = 'text' | 'port' | 'positive' | 'file' | 'ipv4' | 'range' | 'url' | 'https-entry' | 'boolean' | 'log' | 'auth'
type Setting = { kind: Kind, scope: EnvScope, reset: string, description: string, default?: EnvScalar, secret?: boolean }
const kindDescription: Record<Kind, string> = {
  text: '非空文本', port: '1 至 65535 的端口整数', positive: '正整数', file: '绝对路径',
  ipv4: 'IPv4 地址', range: '有效的起止端口段', url: '无内嵌凭据的 HTTP(S) URL',
  'https-entry': '无凭据、查询参数和片段的 HTTPS 地址',
  boolean: 'true 或 false', log: '规定的日志级别', auth: 'required 或 anonymous',
}

export const DEFAULT_PLATFORM_PORT = 18120
export const DEFAULT_INSTANCE_START = 18500
export const DEFAULT_INSTANCE_END = 28999
export const DEFAULT_HEAP_MB = 8192

export const environmentSchema: Readonly<Record<string, Setting>> = {
  HEP_PLATFORM_HOST: { kind: 'ipv4', scope: 'platform', reset: 'restart-platform', description: '本机监听 IPv4' },
  HEP_PLATFORM_PORT: { kind: 'port', scope: 'platform', reset: 'restart-platform', default: DEFAULT_PLATFORM_PORT, description: '本机监听端口' },
  HEP_PLATFORM_PUBLIC_URL: { kind: 'url', scope: 'platform', reset: 'restart-platform', description: '管理页面对外入口' },
  HEP_PLATFORM_REMOTE_ACCESS_URL: { kind: 'https-entry', scope: 'platform', reset: 'restart-platform', description: '远程连接设置页分享的公网地址' },
  HEP_PLATFORM_HEAP_MB: { kind: 'positive', scope: 'platform', reset: 'restart-platform', default: DEFAULT_HEAP_MB, description: 'Node.js 老生代 MiB 上限' },
  HEP_DATA_ROOT: { kind: 'file', scope: 'platform', reset: 'restart-platform', description: '数据工作区绝对路径' },
  HEP_WORKSPACE_ID: { kind: 'text', scope: 'platform', reset: 'restart-platform', description: '资源所属工作区 ID' },
  HEP_LOG_LEVEL: { kind: 'log', scope: 'platform', reset: 'restart-platform', default: 'info', description: '平台日志级别' },
  HEP_DATABASE_URL_FILE: { kind: 'file', scope: 'platform', reset: 'restart-platform', secret: true, description: 'PostgreSQL 连接凭据文件' },
  HEP_DATABASE_BROWSER_URL_FILE: { kind: 'file', scope: 'platform', reset: 'next-request', secret: true, description: '数据库浏览专用 PostgreSQL 连接凭据文件' },
  HEP_INSTANCE_PG_ENABLED: { kind: 'boolean', scope: 'platform', reset: 'restart-platform', default: false, description: '使用已激活的 PostgreSQL 实例登记' },
  HEP_EVALUATION_PG_ENABLED: { kind: 'boolean', scope: 'platform', reset: 'restart-platform', default: false, description: '使用已激活的 PostgreSQL 评测登记' },
  HEP_BUSINESS_CONTROL_PG_ENABLED: { kind: 'boolean', scope: 'platform', reset: 'restart-platform', default: false, description: '使用已激活的 PostgreSQL 业务会话索引与访问限制' },
  HEP_MCP_PG_ENABLED: { kind: 'boolean', scope: 'platform', reset: 'restart-platform', default: false, description: '使用已激活的 PostgreSQL MCP 服务和凭据' },
  HEP_GATEWAY_SHARED_TOKEN_FILE: { kind: 'file', scope: 'platform', reset: 'reload-module', secret: true, description: '网关共享凭据文件' },
  HEP_GATEWAY_TIMEOUT_MS: { kind: 'positive', scope: 'platform', reset: 'reload-module', description: '业务网关请求超时毫秒' },
  HEP_GATEWAY_MAX_BODY_BYTES: { kind: 'positive', scope: 'platform', reset: 'reload-module', description: '业务网关请求体上限' },
  HEP_MCP_CONNECT_TIMEOUT_MS: { kind: 'positive', scope: 'platform', reset: 'reload-module', description: 'MCP 连接超时毫秒' },
  HEP_MCP_CALL_TIMEOUT_MS: { kind: 'positive', scope: 'platform', reset: 'reload-module', description: 'MCP 调用超时毫秒' },
  HEP_MCP_PROBE_INTERVAL: { kind: 'positive', scope: 'platform', reset: 'reload-module', description: 'MCP 探测间隔秒' },
  HEP_INSTANCE_PORT_RANGE: { kind: 'range', scope: 'platform', reset: 'new-instance', default: `${DEFAULT_INSTANCE_START}-${DEFAULT_INSTANCE_END}`, description: '托管实例可分配端口段' },
  HEP_RUNTIME_IMAGE: { kind: 'text', scope: 'shared', reset: 'new-instance', description: '共享 Runtime 镜像' },
  HEP_TOOLS_IMAGE: { kind: 'text', scope: 'platform', reset: 'next-evaluation', description: '评测工具镜像' },
  HEP_EVAL_TIMEOUT_MS: { kind: 'positive', scope: 'platform', reset: 'next-evaluation', description: '评测超时毫秒' },
  HEP_RETENTION_DAYS: { kind: 'positive', scope: 'platform', reset: 'next-cleanup', description: '运行产物保留天数' },
  HEP_STORAGE_WARN_BYTES: { kind: 'positive', scope: 'platform', reset: 'next-cleanup', description: '存储诊断告警容量，单位字节' },
  HEP_AUDIT_RETENTION_DAYS: { kind: 'positive', scope: 'platform', reset: 'next-cleanup', default: 180, description: '审计事件保留天数' },
  HEP_INSTANCE_BIND: { kind: 'ipv4', scope: 'shared', reset: 'restart-instance', default: '127.0.0.1', description: '实例 Web 入口监听地址' },
  HEP_INSTANCE_PORT: { kind: 'port', scope: 'instance', reset: 'restart-instance', description: '独立实例的宿主端口' },
  HEP_LLM_BASE_URL: { kind: 'url', scope: 'shared', reset: 'restart-instance', description: '模型服务地址' },
  HEP_LLM_BASE_URL_FILE: { kind: 'file', scope: 'shared', reset: 'restart-instance', secret: true, description: '特殊模型服务地址文件' },
  HEP_LLM_PROVIDER: { kind: 'text', scope: 'shared', reset: 'restart-platform-or-instance', description: '默认模型提供方' },
  HEP_LLM_MODEL: { kind: 'text', scope: 'shared', reset: 'restart-instance', description: '模型名称' },
  HEP_LLM_REASONING_EFFORT: { kind: 'text', scope: 'shared', reset: 'restart-platform-or-instance', description: '默认推理档位' },
  HEP_LLM_API_KEY_FILE: { kind: 'file', scope: 'shared', reset: 'restart-instance', secret: true, description: '实例可用的模型凭据文件' },
  HEP_LLM_API_KEY_PROVIDER: { kind: 'text', scope: 'shared', reset: 'restart-platform-or-instance', description: '凭据文件所属的模型提供方' },
  HEP_MCP_GROUP_URL: { kind: 'url', scope: 'instance', reset: 'restart-instance', description: '实例可用的已发布 MCP 地址' },
  HEP_MCP_GROUP_URL_FILE: { kind: 'file', scope: 'instance', reset: 'restart-instance', secret: true, description: '特殊 MCP 地址文件' },
  HEP_AUTH_MODE: { kind: 'auth', scope: 'instance', reset: 'restart-instance', description: '实例认证方式' },
}

const shellScalar = /^[\p{L}\p{N}_.,:@%/+=\[\]?-]*$/u
export const forbiddenKey = /^(?:DSH_.+|XDG_.+|HOME|PATH|NODE_OPTIONS|BASH_ENV|ENV|LD_.+)$/i
const inlineSecretKeys = new Set(['HEP_LLM_API_KEY', 'HEP_DATABASE_URL', 'HEP_DATABASE_BROWSER_URL', 'HEP_GATEWAY_SHARED_TOKEN'])
const validPort = (value: string) => /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535
const require = createRequire(process.env.HARNESS_PROGRAM_ROOT && isAbsolute(process.env.HARNESS_PROGRAM_ROOT)
  ? join(process.env.HARNESS_PROGRAM_ROOT, 'packages/tooling/hep-deploy/platform-support/plugin/package.json') : new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))

function httpUrl(value: string) {
  try {
    const url = new URL(value)
    const sensitiveQuery = [...url.searchParams.keys()].some(key => /(?:token|key|password|secret|credential)/i.test(key))
    return ['http:', 'https:'].includes(url.protocol) && !!url.hostname && !url.username && !url.password && !url.hash && !sensitiveQuery
  } catch { return false }
}

function parser(kind: Kind) {
  const { z } = require('zod')
  const text = z.string().regex(shellScalar).min(1)
  switch (kind) {
    case 'port': return text.refine(validPort).transform(Number)
    case 'positive': return text.regex(/^\d+$/).transform(Number).pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER))
    case 'file': return text.refine(isAbsolute)
    case 'ipv4': return text.refine((value: string) => isIP(value) === 4)
    case 'range': return text.refine((value: string) => {
      const [start, end, extra] = value.split('-')
      return validPort(start) && validPort(end ?? '') && extra === undefined && Number(start) <= Number(end)
    })
    case 'url': return text.refine(httpUrl)
    case 'https-entry': return text.refine((value: string) => {
      const url = URL.parse(value)
      return value.startsWith('https://') && !!url?.hostname && url.href === url.origin + url.pathname
    })
    case 'boolean': return z.enum(['true', 'false']).transform((value: string) => value === 'true')
    case 'log': return z.enum(['trace', 'debug', 'info', 'warn', 'error'])
    case 'auth': return z.enum(['required', 'anonymous'])
    default: return text
  }
}

export function validateEnvSetting(key: string, value: string, layer: 'platform' | 'instance'):
  { value: EnvScalar } | { id: 'C-CFG-01' | 'C-CFG-05'; error: string } {
  if (forbiddenKey.test(key)) return { id: 'C-CFG-01', error: '键由启动器或 DSH 保留' } as const
  if (inlineSecretKeys.has(key)) return { id: 'C-CFG-05', error: '凭据使用已登记的 _FILE 引用' } as const
  const setting = environmentSchema[key]
  if (!setting) return { id: 'C-CFG-01', error: '键未在 @hep/env 登记' } as const
  if (setting.scope !== 'shared' && setting.scope !== layer) return {
    id: setting.secret ? 'C-CFG-05' : 'C-CFG-01', error: '键与配置文件的作用域不符',
  } as const
  const decoded: { success: boolean; data?: EnvScalar } = parser(setting.kind).safeParse(value)
  if (!decoded.success) return { id: 'C-CFG-01', error: `值须是${kindDescription[setting.kind]}，并符合单行字面量语法` } as const
  return { value: decoded.data! } as const
}
