import { createRequire } from 'node:module'
import type { Check, Finding } from './types.mts'

const require = createRequire(import.meta.url)
const metric = 'source-text-assertions'
const testFile = /(?:^|\/)(?:test|test[-_][^/]*)\.(?:[cm]?[tj]sx?|py)$|\.test\.[cm]?[tj]sx?$|_test\.py$/
const sourcePath = /\.(?:[cm]?[tj]sx?|py|sh)(?:["'`]|\s*[,)]|$)/
const testArtifacts = /(?:\.test\.|(?:^|[\\/])(?:test|tests|fixtures|artifacts|dist|lib)[\\/])/

function finding(path: string, line: number): Finding {
  return { path, line, metric, message: '用实际运行行为的断言替换源码文本断言' }
}

function checkJavaScript(path: string, source: string) {
  const ts: typeof import('typescript') = require('typescript')
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const scopes = new Map<import('typescript').Node, Map<string, boolean>>()
  const findings: Finding[] = []
  const readSource = (text: string) => /\breadFile(?:Sync)?\s*\(/.test(text) && sourcePath.test(text) && !testArtifacts.test(text)
  const gather = (node: import('typescript').Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      let scope: import('typescript').Node = node.parent
      while (scope.parent && !ts.isBlock(scope)) scope = scope.parent
      const names = scopes.get(scope) ?? new Map<string, boolean>()
      names.set(node.name.text, !!node.initializer && readSource(node.initializer.getText(file)))
      scopes.set(scope, names)
    }
    ts.forEachChild(node, gather)
  }
  const isSourceVariable = (node: import('typescript').Node, name: string) => {
    for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
      const assignment = scopes.get(ancestor)?.get(name)
      if (assignment !== undefined) return assignment
    }
    return false
  }
  const walk = (node: import('typescript').Node) => {
    if (ts.isCallExpression(node) && /^assert\.(?:match|doesNotMatch|equal|notEqual|strictEqual|ok|deepEqual)$/.test(node.expression.getText(file))) {
      const claim = node.arguments[0]?.getText(file) ?? ''
      if (readSource(claim) || claim.split(/[^\w$]+/).some(name => isSourceVariable(node, name))) {
        findings.push(finding(path, file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1))
      }
    }
    ts.forEachChild(node, walk)
  }
  gather(file)
  walk(file)
  return findings
}

function checkPython(path: string, source: string) {
  const reads = new Set<string>()
  const findings: Finding[] = []
  const readSource = (text: string) => /\.read_text\(/.test(text) && sourcePath.test(text) && !testArtifacts.test(text)
  for (const [index, line] of source.split('\n').entries()) {
    if (/^\s*(?:async\s+)?def\s+/.test(line)) reads.clear()
    const assigned = /^\s*(\w+)\s*=\s*(.*)$/.exec(line)
    if (assigned && readSource(assigned[2])) reads.add(assigned[1])
    const claim = /^\s*assert\s+(.+)$/.exec(line)?.[1]
    if (claim && (readSource(claim) || claim.split(/\W+/).some(name => reads.has(name)))) findings.push(finding(path, index + 1))
  }
  return findings
}

export function sourceAssertionFindings(path: string, source: string) {
  if (!testFile.test(path) || /(?:^|\/)(?:archive|dist|fixtures|lib|node_modules)\//.test(path)
    || !/\b(?:readFile(?:Sync)?|read_text)\s*\(/.test(source)) return []
  return path.endsWith('.py') ? checkPython(path, source) : checkJavaScript(path, source)
}

export const sourceAssertionsCheck: Check = {
  id: 'C-TEST-02', mode: 'ratchet', scope: 'files', points: ['L'], metrics: [metric],
  run: ({ files, read }) => files.filter(path => testFile.test(path)).flatMap(path => sourceAssertionFindings(path, read(path)?.toString('utf8') ?? '')),
}
