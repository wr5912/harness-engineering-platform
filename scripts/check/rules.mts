import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, matchesGlob, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { pluginCatalogCheck } from './plugin-catalog.mts'
import { archiveReferences, docRules } from './doc-rules.mts'
import { sourceAssertionsCheck } from './source-assertions.mts'
import { agentsInstructionsCheck } from './agents-instructions.mts'
import { pathsCheck } from './path-rules.mts'
import { isHepLabLocalFile, workspaceLocalPath } from '../../packages/host/hep-context/contracts/paths.ts'
import { allocatePublicationScratch } from '../../packages/host/hep-context/contracts/migration-file.ts'
import type { Check, Context, Finding } from './types.mts'
import { metrics } from './quality.mts'
import { isolationChecks } from './isolation.mts'
import { externalChecks } from './external-checks.mts'
import { assetContractRules } from './asset-contract-rules.mts'
import { businessCouplingCheck } from './business-coupling.mts'
import { mcpDependencyCheck, peerDependencyCheck, pnpmLockCheck, runtimeDependencyScopeCheck } from './dependency-rules.mts'
import { mcpConnectionParityCheck } from './mcp-parity.mts'
import { configRules, managedEnvName } from './config-rules.mts'
import { composeRules } from './compose-rules.mts'
import { sqlMigrationsCheck } from './sql-migrations.mts'
import { legacyMechanismsCheck } from './legacy-mechanisms.mts'
import { retiredAgentRegistryPath } from '../../packages/host/hep-context/contracts/paths.ts'
import { languageBoundary } from './language-boundary.mts'
import { lfxPythonCheck } from './lfx-python.mts'
import { standardRuntimeCheck } from './standard-runtime.mts'
import { absentEvaluationResultsDigest, runIdPattern } from '../../packages/host/hep-persistence-postgres/contracts/evaluation-format.ts'

const here = dirname(fileURLToPath(import.meta.url))
const markdown = /\.md$/i
const generated = /(?:^|\/)(?:node_modules|__pycache__|lib|dist|artifacts|evidence|screenshots?)(?:\/|$)|\.(?:log|tsbuildinfo)$|(?:^|\/)screenshot[-_.][^/]+$/i
const machineLocal = /(?:^|\/)(?:node_modules|\.tmp|\.local|\.pnpm-store|\.ruff_cache|\.pytest_cache|\.code-review-graph|__pycache__|\.hep\/(?:cache|state|toolchain|operations|evidence|releases))(?:\/|$)/
const businessPackageOutput = /^packages\/tooling\/hep-deploy\/platform-support\/plugin\/business\/(?:packages\/|runtime-layout\.json$)/
const records = /(?:^|\/)(?:mcp-probe-results|evidence|logs?|memory|memories|AI纠错记录)(?:\/|$)|\.log$|(?:^|\/)MEMORY\.md$/i
const tests = /(?:^|\/)(?:test|test[-_][^/]*)\.(?:[cm]?[tj]sx?|py)$|\.test\.[cm]?[tj]sx?$|_test\.py$/
const sources = /\.(?:[cm]?[tj]sx?|sh|py|ya?ml|json|toml|env)$|(?:^|\/)dsh-(?:dev|eval|deploy|platform)$/

export function gitleaksCommand() {
  const cache = workspaceLocalPath(resolve(here, '..', '..'), 'check-tools', 'gitleaks')
  return process.env.HEP_GITLEAKS || (existsSync(cache) ? cache : 'gitleaks')
}

function scanRecords({ point, files, read }: Context): Finding[] {
  const paths = files.filter(path => records.test(path))
  if (!paths.length) return []
  const scratch = allocatePublicationScratch(resolve(here, '..', '..'))
  try {
    const source = join(scratch.path, 'source')
    mkdirSync(source, { mode: 0o700 })
    for (const path of paths) {
      const data = read(path)
      if (!data) continue
      const target = join(source, path)
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      writeFileSync(target, data, { mode: 0o600 })
    }
    const report = join(scratch.path, 'findings.json')
    const result = spawnSync(gitleaksCommand(), ['dir', source, '--no-banner', '--redact=100', '--report-format', 'json',
      '--report-path', report, '--exit-code', '3', '--config', join(here, 'gitleaks.toml')], {
      cwd: scratch.path, timeout: point === 'H' ? 6000 : 45_000, encoding: 'utf8',
    })
    if (result.error || ![0, 3].includes(result.status ?? -1)) {
      throw Error('gitleaks 未能扫描记录。运行 scripts/check/bootstrap-gitleaks.sh 或设置 HEP_GITLEAKS')
    }
    if (result.status === 0) return []
    const matches = JSON.parse(readFileSync(report, 'utf8')) as { File: string, StartLine: number, RuleID: string }[]
    return matches.map(item => ({
      path: isAbsolute(item.File) ? relative(source, item.File) : item.File,
      line: item.StartLine,
      message: `移除记录中的凭据并核对来源（${item.RuleID}）`,
    }))
  } finally {
    scratch.close()
  }
}

function portConstants({ files, read }: Context): Finding[] {
  const findings: Finding[] = []
  for (const path of files) {
    if (!(sources.test(path) || basename(path) === 'dsh-dev') || path === 'scripts/check/rules.mts' || managedEnvName.test(basename(path))
      || path === 'packages/host/hep-context/contracts/environment-schema.ts' || /(?:^|\/)\.?credentials(?:\.[^/]+)*$/.test(path)
      || tests.test(path) || generated.test(path)
      || /(?:^|\/)(?:test|tests|fixtures)(?:\/|$)|(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json)$/.test(path)) continue
    const frozen = /^evolution\/runs\/([^/]+)\/inputs\.lock\.json$/.exec(path)
    if (frozen && runIdPattern.test(frozen[1])) continue
    for (const [index, line] of (read(path)?.toString('utf8') ?? '').split('\n').entries()) {
      const ports = line.match(/\b(?:18120|18500|28999)\b/g)
      if (ports) findings.push({ path, line: index + 1, message: `从 @hep/env 的 schema 引用端口 ${[...new Set(ports)].join('、')}` })
    }
  }
  return findings
}

type MarkdownNode = {
  type: string
  children?: MarkdownNode[]
  value?: string
  url?: string
  position?: { start: { line: number } }
}

function* nodes(node: MarkdownNode): Generator<MarkdownNode> {
  yield node
  for (const child of node.children ?? []) yield* nodes(child)
}

const markupText = (node: MarkdownNode): string => node.value ?? (node.children ?? []).map(markupText).join('')

type MarkdownSource = { url: URL, commitPrefix: string, sha256: string }

function pinnedMarkdownSource(value: unknown, sha256: unknown): MarkdownSource | undefined {
  if (typeof value !== 'string' || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return
  const url = URL.parse(value)
  const commitPrefix = url?.pathname.match(/^\/[\w-]+\/[\w.-]+\/[0-9a-f]{40}\//)?.[0]
  if (url?.origin !== 'https://raw.githubusercontent.com' || url.username || url.password || url.search || url.hash
    || !commitPrefix || !markdown.test(url.pathname)) return
  return { url, commitPrefix, sha256 }
}

function sourceDocuments(agent: string, read: Context['read']) {
  const sources = new Map<string, MarkdownSource | undefined>()
  const parseAsset = (path: string) => {
    const bytes = read(path)
    try { return bytes && parse(bytes.toString('utf8'), { logLevel: 'silent' }) }
    catch { return undefined }
  }
  const asset = (value: unknown) => typeof value === 'string' && value && !posix.isAbsolute(value)
    && !value.split('/').some(part => !part || part === '.' || part === '..') ? posix.join(agent, value) : undefined
  const assets = parseAsset(`${agent}/harness.yaml`)?.loadable_assets
  const workspace = asset(assets?.workspace), managed = asset(assets?.managed_root), profile = asset(assets?.profile_patch)
  if (!workspace || !managed || !profile?.startsWith(`${managed}/`) || !/\.ya?ml$/.test(profile)) return sources
  const operations = parseAsset(profile)
  if (!Array.isArray(operations)) return sources
  const entries = operations.flatMap(operation => Array.isArray(operation?.insert) ? operation.insert : [])
  const documents = entries.flatMap(entry => entry?.name === '/opt/dsh-managed/task-runtime.mjs' && entry.config?.kind === 'research'
    && Array.isArray(entry.config.sourceDocuments) ? entry.config.sourceDocuments : [])
  for (const document of documents) {
    if (typeof document?.path !== 'string' || !/^references\/[a-z0-9-]+\.md$/.test(document.path)) continue
    const path = posix.join(workspace, document.path)
    sources.set(path, sources.has(path) ? undefined : pinnedMarkdownSource(document.url, document.sha256))
  }
  return sources
}

function researchMarkdownSources(root: string, read: Context['read']) {
  const imports = new Map<string, ReturnType<typeof sourceDocuments>>()
  const physicalRoot = realpathSync(root)
  // 声明和快照只能来自该智能体自己的资产位置。
  const directFile = (path: string) => {
    const target = join(physicalRoot, path)
    return existsSync(target) && realpathSync(target) === target
  }
  const readAsset = (path: string) => directFile(path) ? read(path) : undefined
  return (path: string, bytes: Buffer): { source?: MarkdownSource; finding?: Finding } => {
    const agent = /^(agents\/[a-z0-9-]+)\//.exec(path)?.[1]
    if (!agent || !/\/references\/[a-z0-9-]+\.md$/.test(path) || !directFile(path)) return {}
    if (!imports.has(agent)) imports.set(agent, sourceDocuments(agent, readAsset))
    const source = imports.get(agent)?.get(path)
    if (!source || createHash('sha256').update(bytes).digest('hex') === source.sha256) return { source }
    return { finding: { path, message: '固定上游文档 SHA-256 不符，按本地链接继续校验' } }
  }
}

function expectedAbsentRunResults(root: string, path: string, bytes: Buffer, read: Context['read']): string | undefined {
  const id = /^evolution\/runs\/([^/]+)\/report\.md$/.exec(path)?.[1]
  if (!id || !runIdPattern.test(id)) return
  const directory = posix.dirname(path)
  const raw = read(posix.join(directory, 'run.yaml')) ?? read(posix.join(directory, 'run.json'))
  if (!raw) return
  try {
    const manifest = parse(raw.toString('utf8'), { logLevel: 'silent' })
    const expected = absentEvaluationResultsDigest(manifest?.status)
    if (manifest?.run_id === id && expected && manifest.results_sha256 === expected
      && manifest.report_sha256 === createHash('sha256').update(bytes).digest('hex')) {
      return join(root, directory, 'results.jsonl')
    }
  } catch { return }
}

function markdownLinkFinding(root: string, path: string, node: MarkdownNode, anchorsFor: (path: string) => Set<string>,
  source?: MarkdownSource, expectedAbsent?: string): Finding | undefined {
  const url = node.url
  if (!url || isAbsolute(url) || /^[a-z][a-z0-9+.-]*:/i.test(url)) return
  const [pathname, fragment] = url.split('#', 2)
  const line = node.position?.start.line
  try {
    const decoded = decodeURIComponent(pathname)
    const anchor = decodeURIComponent(fragment ?? '')
    if (pathname && source) {
      const upstream = new URL(url, source.url)
      const upstreamPath = posix.normalize(decodeURIComponent(upstream.pathname))
      if (upstream.origin !== source.url.origin || !upstreamPath.startsWith(source.commitPrefix)) {
        return { path, line, message: '相对链接超出固定上游提交根' }
      }
      // 其他上游文件等同普通外链；同页锚点仍可使用已核对的本地字节。
      if (upstreamPath !== decodeURIComponent(source.url.pathname)) return
    }
    const target = pathname && !source ? resolve(root, dirname(path), decoded) : join(root, path)
    if (!existsSync(target) && (fragment || target !== expectedAbsent)) return { path, line, message: `修复相对链接目标 ${relative(root, target)}` }
    if (anchor && markdown.test(target) && !/^L\d+(?:-L\d+)?$/.test(anchor) && !anchorsFor(target).has(anchor)) {
      return { path, line, message: `修复链接的标题或锚点 ${relative(root, target)}#${anchor}` }
    }
  } catch (error) {
    const message = error instanceof URIError ? '修复链接中的无效 URL 转义' : '确认链接目标可读'
    return { path, line, message }
  }
}

async function markdownChecks(context: Context) {
  const { root, files, read } = context
  const findings = archiveReferences(context)
  const mdFiles = files.filter(path => markdown.test(path) && !/(?:^|\/)(?:test|tests)\/evidence\//.test(path))
  if (!mdFiles.length) return findings
  const [{ unified }, { default: remarkParse }, { default: Slugger }] = await Promise.all([
    import('unified'), import('remark-parse'), import('github-slugger'),
  ])
  const parser = unified().use(remarkParse)
  const researchSource = researchMarkdownSources(root, read)
  const anchors = new Map<string, Set<string>>()
  const anchorsFor = (path: string) => {
    const cached = anchors.get(path)
    if (cached) return cached
    const content = readFileSync(path, 'utf8')
    const slugger = new Slugger()
    const values = new Set([
      ...[...nodes(parser.parse(content))].filter(item => item.type === 'heading').map(item => slugger.slug(markupText(item))),
      ...[...content.matchAll(/<[a-z][a-z0-9]*\b[^>]*\b(?:id|name)=["']([^"']+)["']/gi)].map(match => match[1]),
    ])
    anchors.set(path, values)
    return values
  }
  for (const path of mdFiles) {
    const bytes = read(path)
    if (!bytes?.length) continue
    const { source, finding: provenanceFinding } = researchSource(path, bytes)
    const expectedAbsent = expectedAbsentRunResults(root, path, bytes, read)
    if (provenanceFinding) findings.push(provenanceFinding)
    for (const node of nodes(parser.parse(bytes.toString('utf8')))) {
      const finding = markdownLinkFinding(root, path, node, anchorsFor, source, expectedAbsent)
      if (finding) findings.push(finding)
    }
  }
  return findings
}

function testReachability(context: Context): Finding[] {
  const config = context.read('.hep/checks.json')
  const suites = config ? JSON.parse(config.toString()).test_suites ?? {} : {}
  const patterns = Object.values(suites).flat() as string[]
  const missingAgents = patterns.flatMap(pattern => {
    const agent = /^agents\/([a-z0-9-]+)\//u.exec(pattern)?.[1]
    return agent && !context.allFiles.includes(`agents/${agent}/harness.yaml`)
      ? [{ path: '.hep/checks.json', message: `测试登记引用了不存在的 Harness：${pattern}` }] : []
  })
  return missingAgents.concat(context.files.filter(path => tests.test(path) && !generated.test(path) && !/(?:^|\/)fixtures\//.test(path))
    .filter(path => !patterns.some(pattern => matchesGlob(path, pattern)) && context.read(path) !== undefined)
    .map(path => ({ path, message: '把测试接入可执行的 hep test 套件，并登记其发现路径' })))
}

function localStorageFindings(context: Context) {
  const findings = context.allFiles.filter(path => machineLocal.test(path) || businessPackageOutput.test(path))
    .map(path => ({ path, message: '生成制品、暂存、依赖目录和本地状态须被 Git 忽略' }))
  const probes = ['node_modules', 'zz-test-check/node_modules', '.tmp', '.hep/state', '.hep/cache', '.hep/toolchain',
    '.hep/operations', '.hep/evidence', '.hep/releases'].map(path => `${path}/.hep-check-probe`)
  let ignored = new Set<string>()
  try {
    const output = context.git(['check-ignore', '--no-index', '-z', '--stdin'], probes.join('\0') + '\0')
    ignored = new Set(output.split('\0'))
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error
  }
  for (const path of probes) {
    if (!ignored.has(path)) findings.push({ path: '.gitignore', message: `忽略本地依赖和状态路径 ${path.split('/').slice(0, -1).join('/')}/` })
  }
  return findings
}

function outputs(context: Context): Finding[] {
  const legacyWrites = legacyStorageWrites(context)
  if (context.point === 'L') return [...localStorageFindings(context), ...legacyWrites]
  const control = Boolean(context.read('.hep/sources.json'))
  const rootFiles = control ? context.files.filter(path => context.read(path) !== undefined &&
    (isHepLabLocalFile(path) || path.startsWith('manager-workspace/') && path !== 'manager-workspace/.manager-workspace')) : []
  const misplaced = new Set(rootFiles)
  const findings = context.files.filter(path => !misplaced.has(path)
    && (generated.test(path) || machineLocal.test(path) || businessPackageOutput.test(path)))
    .map(path => ({ path, message: '从暂存区移除生成产物、日志、截图或证据' }))
  findings.push(...rootFiles.map(path => ({ path, message: '控制仓只跟踪研发文件、配置和管理工作区标记，移除本地状态或越界资产' })))
  findings.push(...legacyWrites)
  // 仅当忽略规则受改动时检查暂存版本，避免扫描工作树中的未暂存内容。
  if (!context.files.includes('.gitignore')) return findings
  const ignored = new Set((context.read('.gitignore')?.toString('utf8') ?? '').split(/\r?\n/))
  for (const pattern of ['dist/', 'lib/', 'artifacts/', 'evidence/', 'screenshots/', '*.log', '*.tsbuildinfo']) {
    if (!ignored.has(pattern)) findings.push({ path: '.gitignore', message: `保留生成产物忽略规则 ${pattern}` })
  }
  return findings
}

function legacyStorageWrites({ files, read }: Context): Finding[] {
  const legacy = /(?:mkdir(?:Sync)?|open(?:Sync)?|writeFile(?:Sync)?|mkdtemp(?:Sync)?|mktemp)\b.*['"`/]\.local\/(?!bin(?:\/|['"]|$)|share(?:\/|['"]|$))/
  return files.flatMap(path => {
    if (!/\.(?:[cm]?[jt]s|py|sh)$/.test(path) || /(?:^|\/)(?:test(?:s)?|fixtures?|examples|patches)\/|\.test\./.test(path)) return []
    return (read(path)?.toString('utf8').split('\n') ?? []).flatMap((line, index) =>
      legacy.test(line) && !line.trimStart().startsWith('#') && !line.trimStart().startsWith('//')
        ? [{ path, line: index + 1, message: '将新写入的暂存或本地状态放入所属仓的 .tmp 或 .hep' }] : [])
  })
}

function commitMessage({ commitMessage }: Context): Finding[] {
  const [title = '', ...body] = (commitMessage ?? '').split('\n')
  const subject = title.replace(/^[a-z]+(?:\([^)]+\))?!?:\s*/i, '').trim()
  const generic = /^(?:更新代码|更新文件|修复问题|修复错误|优化代码|提交修改|更新|修复|update(?: code| files)?|fix(?: bug| issue)?|changes|wip)[.!。！]*$/i
  return subject.length >= 3 && !generic.test(subject) && body[0]?.trim() === '' && body.some(line => /[\p{L}\p{N}]/u.test(line))
    ? [] : [{ path: 'COMMIT_EDITMSG', message: '标题写明动作和对象。正文说明变更原因、影响和验证' }]
}

function businessHookPaths({ root, read }: Context): Finding[] {
  const config = JSON.parse(read('.hep/checks.json')?.toString('utf8') ?? '{}')
  const active = (point: 'H' | 'L', scope: 'files' | 'commit') => config.checks.filter((id: string) =>
    id !== 'C-CON-05' && rules.some(item => item.id === id && item.points.includes(point) && item.scope === scope))
  const expected = { 'pre-commit': active('H', 'files'), 'commit-msg': active('H', 'commit'), 'pre-push': active('L', 'files') }
  const deferred = config.hook_deferred
  if (!deferred || Object.entries(expected).some(([hook, ids]) => JSON.stringify(deferred[hook]) !== JSON.stringify(ids))) {
    return [{ path: '.hep/checks.json', message: '按实际执行点更新业务 hook 的延期检查列表' }]
  }
  const path = read('tools/hep_check.py') ? 'tools/hep_check.py' : 'tools/hep-check.mts'
  const entry = join(root, path)
  if (!read(path)?.length || !existsSync(entry) || !lstatSync(entry).isFile()) return [{ path, message: '业务检查入口必须为仓内非空实体文件' }]
  const interpreter = path.endsWith('.py') ? process.env.HEP_PYTHON || 'python3' : process.execPath
  const result = spawnSync(interpreter, [entry, '--guard-json'], {
    cwd: root, encoding: 'utf8', timeout: 6000,
  })
  if (result.error || result.status !== 0) throw Error(result.stderr?.trim() || result.error?.message || '业务入口校验失败')
  return JSON.parse(result.stdout)
}

function duplicatedRepositoryPins(context: Context): Finding[] {
  const legacy = 'locks/repositories.yaml'
  const declarations = new Set(['.hep/sources.json', 'config/repositories.json'])
  return context.files.flatMap(path => {
    const content = context.read(path)?.toString('utf8')
    if (content === undefined) return []
    if (path === retiredAgentRegistryPath || path.startsWith(retiredAgentRegistryPath + '/')) {
      return [{ path, message: '智能体目录来自业务仓，交付版本由工作区锁定，移除旧来源登记' }]
    }
    if (path === legacy) return [{ path, message: '使用控制仓的 .hep/workspace.lock.yaml，移除旧锁' }]
    if (!declarations.has(path)) return []
    const { repositories = {} } = JSON.parse(content)
    return Object.values(repositories).some(entry => entry && typeof entry === 'object' && 'commit' in entry)
      ? [{ path, message: '仓库声明仅记录来源与位置。当前提交只写入 .hep/workspace.lock.yaml' }]
      : []
  })
}

export const rules: Check[] = [
  agentsInstructionsCheck(id => rules.some(rule => rule.id === id)),
  ...docRules,
  { id: 'C-DATA-01', scope: 'files', points: ['H'], mode: 'block', run: context => context.files
    .filter(path => context.size(path) > 1_000_000)
    .map(path => ({ path, message: '将超过 1 MB 的文件移入制品或证据存储，保留必要引用' })) },
  { id: 'C-SSOT-06', scope: 'files', points: ['H', 'L'], mode: 'block', run: outputs },
  { id: 'C-SSOT-01', scope: 'files', points: ['H', 'L'], mode: 'block', run: duplicatedRepositoryPins },
  pathsCheck,
  legacyMechanismsCheck,
  { id: 'C-CON-05', scope: 'files', points: ['H'], mode: 'block', run: businessHookPaths },
  { id: 'C-COMMIT-01', scope: 'commit', points: ['H'], mode: 'block', run: commitMessage },
  { id: 'C-SEC-01', scope: 'files', points: ['H', 'L'], mode: 'block', run: scanRecords },
  languageBoundary,
  lfxPythonCheck,
  { id: 'C-PORT-01', scope: 'files', points: ['L'], mode: 'block', run: portConstants },
  { id: 'C-DOC-02', scope: 'files', points: ['L'], mode: 'block', run: markdownChecks },
  { id: 'C-TEST-01', scope: 'files', points: ['L'], mode: 'block', run: testReachability },
  sourceAssertionsCheck,
  { id: 'C-REV-01', scope: 'files', points: ['L'], mode: 'ratchet', metrics, run: async context => (await import('./quality.mts')).quality(context) },
  ...isolationChecks,
  ...externalChecks,
  ...assetContractRules,
  businessCouplingCheck,
  pluginCatalogCheck,
  mcpDependencyCheck,
  peerDependencyCheck,
  runtimeDependencyScopeCheck,
  standardRuntimeCheck,
  mcpConnectionParityCheck,
  pnpmLockCheck,
  ...configRules,
  ...composeRules,
  sqlMigrationsCheck,
]

export function registryIds(contents: Buffer | undefined): string[] {
  if (!contents) throw Error('缺少 .hep/checks.json，请先同步对应仓库整改版本')
  const data = JSON.parse(contents.toString()) as { checks?: string[] }
  if (!Array.isArray(data.checks) || !data.checks.length || new Set(data.checks).size !== data.checks.length || data.checks.some(id => !rules.some(item => item.id === id))) {
    throw Error('.hep/checks.json 包含不存在或重复的检查 ID')
  }
  return data.checks
}
