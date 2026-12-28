import { posix } from 'node:path'

export const limits = {
  max_members: 20_000,
  max_unpacked_bytes: 1024 ** 3,
  max_archive_bytes: 1024 ** 3,
  max_config_bytes: 1024 ** 2,
  max_findings: 1000,
  max_tar_metadata_entry_bytes: 1024 ** 2,
  max_tar_metadata_bytes: 4 * 1024 ** 2,
  max_tar_metadata_records: 128,
  max_tar_padding_bytes: 1024 ** 2,
}
export const maxPathChars = 1024
const maxConfigNodes = 20_000
const sensitiveNames = new Set(['.env', '.npmrc', '.pypirc', '.netrc', 'credentials.json', 'credentials.yaml', 'credentials.yml', 'id_rsa', 'id_ed25519'])
const secretExtensions = new Set(['.pem', '.key', '.p12', '.pfx', '.jks'])
const riskyBooleans = new Set(['allowUnsandboxedCommands', 'bypassPermissions', 'dangerouslySkipPermissions'])
const manualChecks = [
  '确认资产来源、许可证和数据处理授权。',
  '逐项重建目标 Runtime 的权限、Hook、工具和网络边界；不得原样激活旧配置。',
  '选择一个明确研究问题，在新的 Experiment 中用目标 Runtime 重新观察。',
]

type Finding = { code: string; message: string; path?: string }
export type MemberKind = 'directory' | 'file' | 'symlink' | 'hardlink' | 'special' | 'unreadable'
type SourceKind = 'directory' | 'archive' | 'tar' | 'zip'
type Trail = { key: string; parent?: Trail }

export class InspectionReadError extends Error {
  readonly code: string
  readonly path?: string

  constructor(code: string, message: string, path?: string) {
    super(message)
    this.code = code
    this.path = path
  }
}

export class ArchiveLimitError extends InspectionReadError {}

const issue = (code: string, message: string, path?: string): Finding => ({ code, message, ...(path ? { path } : {}) })

export function safeDisplay(rawName: string) {
  return Array.from(rawName).slice(0, 500).map(char => char === ' ' || !/[\p{C}\p{Z}]/u.test(char) ? char : '?').join('')
}

export function pathView(name: string) {
  const chars = Array.from(name)
  const portable = chars.slice(0, maxPathChars).join('').replaceAll('\\', '/')
  const normalized = posix.normalize(portable).replace(/^\/+|\/+$/g, '')
  return {
    tooLong: chars.length > maxPathChars,
    absolute: portable.startsWith('/') || /^[A-Za-z]:\//.test(portable),
    traversal: portable.split('/').includes('..'),
    normalized: normalized === '.' ? '' : normalized,
  }
}

function foldPath(path: string) {
  return Array.from(path, char => char === 'ı' ? char : char === 'ẞ' ? 'ss' : char.toUpperCase().toLowerCase()).join('')
}

function sensitiveName(name: string) {
  const base = posix.basename(name.toLowerCase())
  return sensitiveNames.has(base) || base.startsWith('.env.') || secretExtensions.has(posix.extname(base))
    || /(^|[-_.])(secret|secrets|token|tokens|credential|credentials)([-_.]|$)/.test(base)
}

export function isConfig(name: string) {
  return /(?:^|\/)\.claude\/settings(?:\.local)?\.json$/.test(name.toLowerCase().replaceAll('\\', '/'))
}

export const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
function pythonTruthy(value: unknown) {
  if (Array.isArray(value)) return value.length > 0
  if (isObject(value)) return Object.keys(value).length > 0
  return Boolean(value)
}

function trailText(trail: Trail) {
  const keys = []
  for (let item: Trail | undefined = trail; item; item = item.parent) keys.push(item.key)
  return safeDisplay(keys.reverse().join('.'))
}

function settingsEntries(value: unknown): [string, unknown][] {
  if (Array.isArray(value)) return value.map((item, index) => [String(index), item])
  return isObject(value) ? Object.entries(value) : []
}

export class InspectionState {
  readonly errors: Finding[] = []
  readonly warnings: Finding[] = []
  readonly findingKeys = new Set<string>()
  readonly seen = new Set<string>()
  readonly seenFolded = new Map<string, string>()
  readonly counts = new Map<string, number>()
  memberCount = 0
  unpackedBytes = 0
  sensitiveFilenameCount = 0
  scanTruncated = false

  addFinding(kind: 'errors' | 'warnings', code: string, message: string, path?: string) {
    const key = JSON.stringify([code, path ?? '', message])
    if (this.findingKeys.has(key)) return
    if (this.findingKeys.size >= limits.max_findings) {
      if (this.findingKeys.size === limits.max_findings) {
        this.findingKeys.add('FINDING_LIMIT')
        this.scanTruncated = true
        this.errors.push(issue('FINDING_LIMIT', '发现项超过有界输出上限，检查已按失败处理'))
      }
      return
    }
    this.findingKeys.add(key)
    this[kind].push(issue(code, message, path))
  }

  error(code: string, message: string, path?: string) {
    this.addFinding('errors', code, message, path)
  }

  warning(code: string, message: string, path?: string) {
    this.addFinding('warnings', code, message, path)
  }

  limit(code: string, message: string) {
    this.error(code, message)
    this.scanTruncated = true
  }

  addEntry(name: string, kind: MemberKind, size = 0, encrypted = false) {
    if (this.memberCount >= limits.max_members) {
      this.limit('SOURCE_MEMBER_LIMIT', `成员数量超过 ${limits.max_members} 的有界检查上限`)
      return false
    }
    if (size < 0 || this.unpackedBytes + size > limits.max_unpacked_bytes) {
      this.limit('SOURCE_SIZE_LIMIT', '声明的未压缩总大小超过 1 GiB 有界检查上限')
      return false
    }
    this.memberCount++
    this.unpackedBytes += size
    this.counts.set(kind, (this.counts.get(kind) ?? 0) + 1)
    const shown = safeDisplay(name), { tooLong, absolute, traversal, normalized } = pathView(name)
    if (tooLong) this.error('PATH_TOO_LONG', `成员路径超过 ${maxPathChars} 字符的检查上限`, shown)
    if (absolute) this.error('ABSOLUTE_PATH', '成员使用绝对路径', shown)
    if (traversal) this.error('PATH_TRAVERSAL', '成员路径包含父级跳转', shown)
    if (this.seen.has(normalized)) this.error('DUPLICATE_PATH', '多个成员归一化为同一路径', shown)
    this.seen.add(normalized)
    const folded = foldPath(normalized), previous = this.seenFolded.get(folded)
    if (previous !== undefined && previous !== normalized) this.warning('CASE_COLLISION', '成员路径仅大小写不同，跨平台迁移可能冲突', shown)
    else this.seenFolded.set(folded, normalized)
    if (kind !== 'directory' && kind !== 'file') this.error('UNSAFE_MEMBER_TYPE', `接收源包含链接、特殊或不可读成员：${kind}`, shown)
    if (encrypted) this.warning('ENCRYPTED_MEMBER', '成员已加密，未检查其内容', shown)
    if (sensitiveName(normalized)) {
      this.sensitiveFilenameCount++
      this.warning('SENSITIVE_FILENAME', '发现可能包含凭据或秘密的文件名；未读取或回显其值', shown)
    }
    return true
  }

  inspectConfig(name: string, raw: Buffer | undefined, declaredSize: number) {
    const shown = safeDisplay(name)
    if (declaredSize > limits.max_config_bytes || (raw && raw.length > limits.max_config_bytes)) {
      this.warning('CONFIG_TOO_LARGE', '配置超过 1 MiB 安全解析上限，未检查其内容', shown)
      return
    }
    if (!raw) return
    let text, data: unknown
    try { text = utf8.decode(raw) }
    catch { this.warning('CONFIG_UNREADABLE', '配置无法安全解析：UnicodeDecodeError', shown); return }
    try { data = JSON.parse(text) }
    catch { this.warning('CONFIG_UNREADABLE', '配置无法安全解析：JSONDecodeError', shown); return }
    if (!isObject(data)) {
      this.warning('CONFIG_SHAPE', '配置顶层不是 JSON 对象，需人工确认', shown)
      return
    }
    this.inspectSettings(shown, data)
    this.inspectPermissions(shown, data.permissions)
  }

  inspectSettings(name: string, data: Record<string, unknown>) {
    const pending: { value: unknown; trail?: Trail }[] = [{ value: data }]
    let nodes = 0
    while (pending.length) {
      const { value, trail } = pending.pop()!
      if (++nodes > maxConfigNodes) {
        this.warning('CONFIG_COMPLEXITY_LIMIT', '配置节点超过有界检查上限，需人工复核', name)
        break
      }
      for (const [key, nested] of settingsEntries(value)) {
        const next = { key, parent: trail }
        this.inspectSetting(name, next, nested)
        pending.push({ value: nested, trail: next })
      }
    }
  }

  inspectSetting(name: string, trail: Trail, value: unknown) {
    if (riskyBooleans.has(trail.key) && value === true) this.warning('DANGEROUS_SETTING', `发现放宽沙箱或权限的布尔配置：${trailText(trail)}`, name)
    if (trail.key === 'hooks' && pythonTruthy(value)) this.warning('ACTIVE_HOOKS', '发现 Hook 配置；禁止在接收阶段执行', name)
  }

  inspectPermissions(name: string, permissions: unknown) {
    if (!isObject(permissions)) return
    if (Array.isArray(permissions.deny) && permissions.deny.length === 0) {
      this.warning('EMPTY_DENY_RULES', '权限 deny 列表为空，迁移前必须重建最小权限边界', name)
    }
    if (Array.isArray(permissions.allow) && permissions.allow.some(item => typeof item === 'string' && (item.includes('Bash(*)') || item.trim() === '*'))) {
      this.warning('BROAD_ALLOW_RULE', '权限 allow 中存在宽泛规则，迁移前必须收敛', name)
    }
  }

  result(sourceKind: SourceKind, digest: string | null, digestScope: string) {
    if (!this.counts.has('file') && !this.scanTruncated) this.warning('EMPTY_SOURCE', '接收源不包含普通文件，无法形成有效资产清单')
    const status = this.errors.length ? 'fail' : this.warnings.length ? 'review_required' : 'pass'
    return {
      code: status === 'pass' ? 0 : 1,
      report: {
        schema_version: '1.0', status, errors: this.errors, warnings: this.warnings, manual_checks: manualChecks,
        summary: {
          member_count: this.memberCount, counts_by_type: Object.fromEntries(this.counts), unpacked_bytes: this.unpackedBytes,
          sensitive_filename_count: this.sensitiveFilenameCount, scan_truncated: this.scanTruncated, limits,
          source_kind: sourceKind, sha256: digest, digest_scope: digest === null ? 'incomplete' : digestScope,
        },
      },
    }
  }
}

export function errorResult(error: unknown) {
  const finding = error instanceof InspectionReadError ? issue(error.code, error.message, error.path)
    : issue('INPUT_ERROR', error instanceof Error ? error.message : '无法安全读取接收源')
  return { code: 2, report: { schema_version: '1.0', status: 'error', errors: [finding], warnings: [], manual_checks: [], summary: {} } }
}
