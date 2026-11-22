import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { docRules } from './doc-rules.mts'
import { sourceAssertionsCheck } from './test-assertions.mts'
import { agentsInstructionsCheck } from './agents-instructions.mts'
import { pathsCheck } from './path-rules.mts'
import { workspaceLocalPath } from '../paths.mts'
import type { Check, Context, Finding } from './types.mts'
import { metrics } from './quality.mts'
import { isolationChecks } from './isolation.mts'
import { externalChecks } from './external-checks.mts'
import { mcpDependencyCheck, peerDependencyCheck, pnpmLockCheck } from './dependency-rules.mts'
import { configRules, managedEnvName } from './config-rules.mts'
import { composeRules } from './compose-rules.mts'
import { sqlMigrationsCheck } from './sql-migrations.mts'
import { legacyMechanismsCheck } from './legacy-mechanisms.mts'

const here = dirname(fileURLToPath(import.meta.url))
const markdown = /\.md$/i
const generated = /(?:^|\/)(?:node_modules|__pycache__|lib|dist|artifacts|evidence|screenshots?)(?:\/|$)|\.(?:log|tsbuildinfo)$|(?:^|\/)screenshot[-_.][^/]+$/i
const records = /(?:^|\/)(?:mcp-probe-results|evidence|logs?|memory|memories|AI纠错记录)(?:\/|$)|\.log$|(?:^|\/)(?:MEMORY|AI纠错经验总结)\.md$/i
const tests = /(?:^|\/)(?:test|test[-_][^/]*)\.(?:[cm]?[tj]sx?|py)$|\.test\.[cm]?[tj]sx?$|_test\.py$/
const sources = /\.(?:[cm]?[tj]sx?|sh|py|ya?ml|json|toml|env)$|(?:^|\/)dsh-(?:dev|eval|deploy|platform)$/

export function gitleaksCommand() {
  const cache = workspaceLocalPath(resolve(here, '..', '..'), 'check-tools', 'gitleaks')
  return process.env.HEP_GITLEAKS || (existsSync(cache) ? cache : 'gitleaks')
}

function scanRecords({ point, files, read }: Context): Finding[] {
  const paths = files.filter(path => records.test(path))
  if (!paths.length) return []
  const temporary = mkdtempSync(join(tmpdir(), 'hep-check-records-'))
  try {
    const source = join(temporary, 'source')
    mkdirSync(source, { mode: 0o700 })
    for (const path of paths) {
      const data = read(path)
      if (!data) continue
      const target = join(source, path)
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      writeFileSync(target, data, { mode: 0o600 })
    }
    const report = join(temporary, 'findings.json')
    const result = spawnSync(gitleaksCommand(), ['dir', source, '--no-banner', '--redact=100', '--report-format', 'json',
      '--report-path', report, '--exit-code', '3', '--config', join(here, 'gitleaks.toml')], {
      cwd: temporary, timeout: point === 'H' ? 6000 : 45_000, encoding: 'utf8',
    })
    if (result.error || ![0, 3].includes(result.status ?? -1)) {
      throw Error('gitleaks 未能扫描记录。运行 platform/check/bootstrap-gitleaks.sh 或设置 HEP_GITLEAKS')
    }
    if (result.status === 0) return []
    const matches = JSON.parse(readFileSync(report, 'utf8')) as { File: string, StartLine: number, RuleID: string }[]
    return matches.map(item => ({
      path: isAbsolute(item.File) ? relative(source, item.File) : item.File,
      line: item.StartLine,
      message: `移除记录中的凭据并核对来源（${item.RuleID}）`,
    }))
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

function portConstants({ files, read }: Context): Finding[] {
  const findings: Finding[] = []
  for (const path of files) {
    if (!(sources.test(path) || basename(path) === 'standalone_agent_launcher') || path === 'platform/check/rules.mts' || managedEnvName.test(basename(path)) || /(?:^|\/)(?:env\/schema\.(?:[cm]?ts|json)|\.?credentials(?:\.[^/]+)*)$/.test(path)
      || tests.test(path) || generated.test(path)
      || /(?:^|\/)(?:test|tests|fixtures)(?:\/|$)|(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json)$/.test(path)) continue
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

async function markdownChecks({ root, files, read }: Context) {
  const mdFiles = files.filter(path => markdown.test(path) && !/(?:^|\/)(?:test|tests)\/evidence\//.test(path))
  if (!mdFiles.length) return []
  const [{ unified }, { default: remarkParse }, { default: Slugger }] = await Promise.all([
    import('unified'), import('remark-parse'), import('github-slugger'),
  ])
  const parser = unified().use(remarkParse)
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
  const findings: Finding[] = []
  for (const path of mdFiles) {
    const data = read(path)?.toString('utf8')
    if (!data) continue
    for (const node of nodes(parser.parse(data))) {
      const url = node.url
      if (!url || isAbsolute(url) || /^[a-z][a-z0-9+.-]*:/i.test(url)) continue
      const [pathname, fragment] = url.split('#', 2)
      const line = node.position?.start.line
      try {
        const target = pathname ? resolve(root, dirname(path), decodeURIComponent(pathname)) : join(root, path)
        const anchor = decodeURIComponent(fragment ?? '')
        if (!existsSync(target)) {
          findings.push({ path, line, message: `修复相对链接目标 ${relative(root, target)}` })
        } else if (anchor && markdown.test(target) && !/^L\d+(?:-L\d+)?$/.test(anchor) && !anchorsFor(target).has(anchor)) {
          findings.push({ path, line, message: `修复链接的标题或锚点 ${relative(root, target)}#${anchor}` })
        }
      } catch (error) {
        const message = error instanceof URIError ? '修复链接中的无效 URL 转义' : '确认链接目标可读'
        findings.push({ path, line, message })
      }
    }
  }
  return findings
}

function testReachability(context: Context): Finding[] {
  const config = context.read('.hep/checks.json')
  const suites = config ? JSON.parse(config.toString()).test_suites ?? {} : {}
  const patterns = Object.values(suites).flat() as string[]
  return context.files.filter(path => tests.test(path) && !generated.test(path) && !/(?:^|\/)fixtures\//.test(path))
    .filter(path => !patterns.some(pattern => matchesGlob(path, pattern)) && context.read(path) !== undefined)
    .map(path => ({ path, message: '把测试接入可执行的 hep test 套件，并登记其发现路径' }))
}

function outputs(context: Context): Finding[] {
  const findings = context.files.filter(path => generated.test(path))
    .map(path => ({ path, message: '从暂存区移除生成产物、日志、截图或证据' }))
  // 仅当忽略规则受改动时检查暂存版本，避免扫描工作树中的未暂存内容。
  if (!context.files.includes('.gitignore')) return findings
  const ignored = new Set((context.read('.gitignore')?.toString('utf8') ?? '').split(/\r?\n/))
  for (const pattern of ['dist/', 'lib/', 'artifacts/', 'evidence/', 'screenshots/', '*.log', '*.tsbuildinfo']) {
    if (!ignored.has(pattern)) findings.push({ path: '.gitignore', message: `保留生成产物忽略规则 ${pattern}` })
  }
  return findings
}

function commitMessage({ commitMessage }: Context): Finding[] {
  const [title = '', ...body] = (commitMessage ?? '').split('\n')
  const subject = title.replace(/^[a-z]+(?:\([^)]+\))?!?:\s*/i, '').trim()
  const generic = /^(?:更新代码|更新文件|修复问题|修复错误|优化代码|提交修改|更新|修复|update(?: code| files)?|fix(?: bug| issue)?|changes|wip)[.!。！]*$/i
  return subject.length >= 3 && !generic.test(subject) && body[0]?.trim() === '' && body.some(line => /[\p{L}\p{N}]/u.test(line))
    ? [] : [{ path: 'COMMIT_EDITMSG', message: '标题写明动作和对象。正文说明变更原因、影响和验证' }]
}

function duplicatedRepositoryPins(context: Context): Finding[] {
  const legacy = 'locks/repositories.yaml'
  const declarations = new Set(['.hep-lab/sources.json', 'config/repositories.json'])
  return context.files.flatMap(path => {
    const content = context.read(path)?.toString('utf8')
    if (content === undefined) return []
    if (path === legacy) return [{ path, message: '使用控制仓的 .hep-lab/workspace.lock.yaml，移除旧锁' }]
    if (!declarations.has(path)) return []
    const { repositories = {} } = JSON.parse(content)
    return Object.values(repositories).some(entry => entry && typeof entry === 'object' && 'commit' in entry)
      ? [{ path, message: '仓库声明仅记录来源与位置。当前提交只写入 .hep-lab/workspace.lock.yaml' }]
      : []
  })
}

export const rules: Check[] = [
  agentsInstructionsCheck(id => rules.some(rule => rule.id === id)),
  ...docRules,
  { id: 'C-DATA-01', scope: 'files', points: ['H'], mode: 'block', run: context => context.files
    .filter(path => context.size(path) > 1_000_000)
    .map(path => ({ path, message: '将超过 1 MB 的文件移入制品或证据存储，保留必要引用' })) },
  { id: 'C-SSOT-06', scope: 'files', points: ['H'], mode: 'block', run: outputs },
  { id: 'C-SSOT-01', scope: 'files', points: ['L'], mode: 'block', run: duplicatedRepositoryPins },
  pathsCheck,
  legacyMechanismsCheck,
  { id: 'C-COMMIT-01', scope: 'commit', points: ['H'], mode: 'block', run: commitMessage },
  { id: 'C-SEC-01', scope: 'files', points: ['H', 'L'], mode: 'block', run: scanRecords },
  { id: 'C-TS-01', scope: 'files', points: ['H'], mode: 'block', run: ({ files, added }) => files
    .filter(path => added.has(path) && /^(?:platform|runtime|plugins)\/.*\.(?:py|mjs|sh)$/.test(path)
      && !tests.test(path) && !/(?:^|\/)(?:test|tests|fixtures|bootstrap)(?:\/|$)/.test(path)
      && !/(?:^|\/)(?:bootstrap-[^/]+|[^/]+-bootstrap)\.sh$/.test(path))
    .map(path => ({ path, message: '将新增平台源码改为 TypeScript，测试夹具和引导脚本按目录归属保留' })) },
  { id: 'C-PORT-01', scope: 'files', points: ['L'], mode: 'block', run: portConstants },
  { id: 'C-DOC-02', scope: 'files', points: ['L'], mode: 'block', run: markdownChecks },
  { id: 'C-TEST-01', scope: 'files', points: ['L'], mode: 'block', run: testReachability },
  sourceAssertionsCheck,
  { id: 'C-REV-01', scope: 'files', points: ['L'], mode: 'ratchet', metrics, run: async context => (await import('./quality.mts')).quality(context) },
  ...isolationChecks,
  ...externalChecks,
  mcpDependencyCheck,
  peerDependencyCheck,
  pnpmLockCheck,
  ...configRules,
  ...composeRules,
  sqlMigrationsCheck,
]

export function registryIds(contents: Buffer | undefined): string[] {
  if (!contents) throw Error('缺少 .hep/checks.json，请先同步对应仓库整改版本')
  const data = JSON.parse(contents.toString()) as { checks?: string[] }
  if (!Array.isArray(data.checks) || new Set(data.checks).size !== data.checks.length || data.checks.some(id => !rules.some(item => item.id === id))) {
    throw Error('.hep/checks.json 包含不存在或重复的检查 ID')
  }
  return data.checks
}
