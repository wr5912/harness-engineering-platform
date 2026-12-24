import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join, posix } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { parse } from 'yaml'
import type { Check, Context, Finding } from './types.mts'

const DAY_MS = 24 * 60 * 60 * 1000
const processExpiry = 14 * DAY_MS

function processOwner(path: string) {
  const plan = /^(\.hep\/plans\/[^/]+)\/.+\.(?:md|json|jsonl)$/.exec(path)
  return plan ? plan[1] + '/PLAN.md' : path === '.hep/test-audit.json' ? path : undefined
}

function processState(data: string | undefined, path: string) {
  if (path.endsWith('.json')) return JSON.parse(data ?? '{}').lifecycle
  const frontMatter = data?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1]
  return frontMatter && /^status:/m.test(frontMatter) ? parse(frontMatter) : undefined
}

function completedProcessDocs(context: Context): Finding[] {
  const findings: Finding[] = []
  const documents = context.files.filter(path => path.endsWith('.md'))
  const paths = new Map(documents.map(path => [path, false]))
  for (const path of context.allFiles) {
    const owner = processOwner(path)
    if (owner && context.read(path)) paths.set(owner, true)
  }
  for (const [path, required] of paths) {
    try {
      const value = processState(context.read(path)?.toString('utf8'), path)
      if (required && (!['active', 'done'].includes(value?.status) || typeof value?.purpose !== 'string' || !value.purpose.trim())) {
        findings.push({ path, line: 1, message: '受管过程材料需要在计划正文或审计 lifecycle 声明 status 和 purpose' })
        continue
      }
      if (value?.status !== 'done') continue
      const date = value.completedAt ?? context.git(['log', '-1', '--format=%cs', '--', path]).trim()
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))) {
        findings.push({ path, line: 1, message: '完成的过程文档需要 ISO 日期 completedAt' })
      } else if (Date.now() - Date.parse(date) > processExpiry) {
        findings.push({ path, line: 1, message: '完成已超过 14 天。确认 Git 归档入口后从现行文档移除' })
      }
    } catch {
      findings.push({ path, line: 1, message: '修正过程文档 YAML 元数据' })
    }
  }
  return findings
}

function shippedSnapshotLimitsHistory(root: string) {
  if (!existsSync(join(root, '.git/shallow'))) return false
  const candidates = [root, dirname(root), dirname(dirname(root))]
  for (const candidate of candidates) {
    const base = join(candidate, 'harness-engineering-platform')
    const path = join(base, '.hep/state/installation.json')
    if (existsSync(path) && JSON.parse(readFileSync(path, 'utf8'))?.gitSnapshotPolicy === 'shallow-v1') return true
  }
  return false
}

function verifyHistoryObject(context: Context, commit: string, path: string, limited = false) {
  if (!/^[a-f0-9]{40}$/.test(commit) || !path || path.split('/').some(segment => !segment || segment === '.' || segment === '..')
    || /[\\\r\n\0]/.test(path)) throw Error('归档引用须使用完整提交和原仓内路径')
  const spec = commit + ':' + path
  let type: string
  try { type = context.git(['cat-file', '-t', commit]).trim() }
  catch (error) { if (limited) return; throw error }
  if (type !== 'commit' || context.git(['cat-file', '-t', spec]).trim() !== 'blob') {
    throw Error(`历史对象类型不符：${spec}`)
  }
  return spec
}

function archiveCommandFindings(context: Context, limited: boolean): Finding[] {
  const findings: Finding[] = []
  const indexes = ['.hep/history.md', 'docs/ARCHIVE.md', 'docs/adr/0008-dsh-dev-store-boundary.md', 'README.md']
  for (const path of indexes.filter(path => context.files.includes(path))) {
    const source = context.read(path)?.toString('utf8') ?? ''
    for (const match of source.matchAll(/`git show (?:'([^']+)'|"([^"]+)"|([^\s`]+))`/g)) {
      const reference = match[1] ?? match[2] ?? match[3]!
      const split = reference.indexOf(':')
      try { verifyHistoryObject(context, reference.slice(0, split), reference.slice(split + 1), limited) }
      catch { findings.push({ path, line: source.slice(0, match.index).split('\n').length, message: `归档无法按原提交与路径回读：${reference}` }) }
    }
  }
  return findings
}

function verifyArchiveMedia(context: Context, limited: boolean, index: string) {
  const { media } = JSON.parse(context.read(index)?.toString('utf8') ?? '{}')
  if (!Array.isArray(media)) throw Error('归档媒体清单缺失')
  for (const item of media) {
    const { commit, path } = item.git ?? {}
    const spec = verifyHistoryObject(context, commit, path, limited)
    if (!spec) continue
    if (!Number.isSafeInteger(item.bytes) || item.bytes < 0) throw Error(`原件字节数无效：${path}`)
    const raw = execFileSync('git', ['--no-replace-objects', '-C', context.root, 'cat-file', 'blob', spec],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 32 * 1024 * 1024 })
    if (raw.length !== item.bytes || createHash('sha256').update(raw).digest('hex') !== item.sha256) throw Error(`归档原件摘要不符：${path}`)
  }
}

export function archiveReferences(context: Context): Finding[] {
  const limited = shippedSnapshotLimitsHistory(context.root)
  const findings = archiveCommandFindings(context, limited)
  const index = 'docs/evidence-archive-index.json'
  if (!context.files.includes(index)) return findings
  try { verifyArchiveMedia(context, limited, index) }
  catch (error) { findings.push({ path: index, message: (error as Error).message }) }
  return findings
}

function repositoryDoc(node: ts.Node | undefined, test: string, tracked: ReadonlySet<string>): boolean {
  if (!node) return false
  if (ts.isStringLiteralLike(node)) return node.text.endsWith('.md') && tracked.has(node.text)
  if (ts.isNewExpression(node) && node.expression.getText() === 'URL' && node.arguments?.[0] && ts.isStringLiteralLike(node.arguments[0])) {
    const path = posix.normalize(posix.join(dirname(test), node.arguments[0].text))
    return path.endsWith('.md') && tracked.has(path)
  }
  if (ts.isCallExpression(node) && node.expression.getText() === 'join') {
    return node.arguments.some(arg => ts.isStringLiteralLike(arg) && arg.text.startsWith('docs/') && tracked.has(arg.text))
  }
  return false
}

const pythonDocRule = String.raw`id: static-doc-assert
language: Python
message: 断言仓库文档文案
severity: warning
rule:
  all:
    - inside:
        kind: assert_statement
        stopBy: end
    - any:
        - pattern: '$EXPECTED in Path($DOC).read_text($$$ARGS)'
        - pattern: '$EXPECTED not in Path($DOC).read_text($$$ARGS)'
        - pattern: '$EXPECTED == Path($DOC).read_text($$$ARGS)'
        - pattern: 'Path($DOC).read_text($$$ARGS) == $EXPECTED'
constraints:
  EXPECTED:
    kind: string
  DOC:
    regex: "^[\x22\x27](docs/[^\x22\x27]+\\.md|README\\.md|AGENTS\\.md)[\x22\x27]$"
`

function pythonDocAssertions(context: Context): Finding[] {
  const findings: Finding[] = []
  for (const path of context.files.filter(path => /(?:^|\/)test_[^/]*\.py$/.test(path))) {
    const source = context.read(path)?.toString('utf8')
    if (!source?.includes('read_text(') || !source.includes('.md')) continue
    const command = fileURLToPath(new URL('./node_modules/.bin/ast-grep', import.meta.url))
    const result = spawnSync(command, ['scan', '--stdin', '--json=compact', '--inline-rules', pythonDocRule],
      { input: source, encoding: 'utf8', timeout: 4000 })
    if (result.error || (result.status !== 0 && result.status !== 1)) {
      findings.push({ path, message: '无法使用 ast-grep 检查 Python 文档断言' })
      continue
    }
    const matches = JSON.parse(result.stdout.trim() || '[]')
    for (const match of matches) {
      const target = match.metaVariables.single.DOC.text.slice(1, -1)
      if (context.allFiles.includes(target)) findings.push({ path, line: match.range.start.line + 1,
        message: '用接口、配置或运行输出检验行为，文档链接交给 C-DOC-02' })
    }
  }
  return findings
}

/** 断言运行时生成、复制或返回的文档属于行为验证，固定仓库文档不作为测试口径。 */
function textAssertionsInTests(context: Context): Finding[] {
  const tracked = new Set(context.allFiles)
  const findings: Finding[] = []
  for (const path of context.files.filter(path => /(?:^|\/)(?:test_.*|.*\.(?:test|spec))\.[cm]?[jt]s$/.test(path))) {
    const content = context.read(path)?.toString('utf8')
    if (!content?.includes('readFileSync') || !content.includes('.md')) continue
    const tree = ts.createSourceFile(path, content, ts.ScriptTarget.ESNext, true)
    const fixedDocs = new Set<string>()
    const isDocRead = (node: ts.Node | undefined): boolean => Boolean(node && ts.isCallExpression(node)
      && /(?:^|\.)readFileSync$/.test(node.expression.getText(tree)) && repositoryDoc(node.arguments[0], path, tracked))
    const isDocValue = (node: ts.Node | undefined): boolean => Boolean(node && (isDocRead(node)
      || ts.isIdentifier(node) && fixedDocs.has(node.text)))
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isDocRead(node.initializer)) fixedDocs.add(node.name.text)
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const { expression, name } = node.expression
        if ((expression.getText(tree) === 'assert' && ['match', 'doesNotMatch', 'equal', 'strictEqual'].includes(name.text)
          && isDocValue(node.arguments[0])
          && node.arguments[1] && (ts.isStringLiteralLike(node.arguments[1]) || ts.isRegularExpressionLiteral(node.arguments[1])))
          || (['includes', 'startsWith', 'endsWith'].includes(name.text) && isDocValue(expression)
            && ts.isExpressionStatement(node.parent) === false)) {
          const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1
          findings.push({ path, line, message: '用接口、配置或运行输出检验行为，文档链接交给 C-DOC-02' })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(tree)
  }
  return findings.concat(pythonDocAssertions(context))
}

export const docRules: Check[] = [
  { id: 'C-DOC-01', mode: 'block', scope: 'files', points: ['L'], run: completedProcessDocs },
  { id: 'C-DOC-03', mode: 'block', scope: 'files', points: ['L'], run: textAssertionsInTests },
]
