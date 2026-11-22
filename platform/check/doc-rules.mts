import { spawnSync } from 'node:child_process'
import { dirname, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { parse } from 'yaml'
import type { Check, Context, Finding } from './types.mts'

const DAY_MS = 24 * 60 * 60 * 1000
const processExpiry = 14 * DAY_MS

function completedProcessDocs(context: Context): Finding[] {
  const findings: Finding[] = []
  for (const path of context.files.filter(path => path.endsWith('.md'))) {
    const data = context.read(path)?.toString('utf8')
    const frontMatter = data?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1]
    if (!frontMatter || !/^status:/m.test(frontMatter)) continue
    try {
      const value = parse(frontMatter)
      if (value.status !== 'done') continue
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
