import { posix } from 'node:path'
import ts from 'typescript'

type AddFinding = (path: string, message: string, line: number) => void

const postgresOperations = new Set(['createStore', 'withReadStore', 'sql'])
const sqlHelpers = new Set(['val', 'value', 'ref', 'table', 'id', 'lit', 'literal', 'raw', 'join'])

function isRawPostgresModule(path: string, specifier: string) {
  if (!specifier.startsWith('.')) return specifier === '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
  const target = posix.join(posix.dirname(path), specifier.split(/[?#]/, 1)[0])
  return target === 'packages/tooling/hep-deploy/platform-support/store/store.mts' || target === 'packages/host/hep-persistence-postgres/contracts/postgres-store.ts'
}

function rawPostgresBindings(file: ts.SourceFile) {
  const bindings = new Map<ts.Declaration, string>()
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || !isRawPostgresModule(file.fileName, node.moduleSpecifier.text)) continue
    const names = node.importClause?.namedBindings
    if (!names || node.importClause?.isTypeOnly) continue
    if (ts.isNamespaceImport(names)) { bindings.set(names, '*'); continue }
    for (const item of names.elements) {
      const name = (item.propertyName ?? item.name).text
      if (!item.isTypeOnly && postgresOperations.has(name)) bindings.set(item, name)
    }
  }
  return bindings
}

function rawPostgresOperation(expression: ts.Expression, checker: ts.TypeChecker, bindings: ReadonlyMap<ts.Declaration, string>): string | undefined {
  if (ts.isIdentifier(expression)) {
    const declaration = checker.getSymbolAtLocation(expression)?.declarations?.[0]
    return declaration && bindings.get(declaration)
  }
  if (ts.isParenthesizedExpression(expression) || ts.isAssertionExpression(expression) || ts.isNonNullExpression(expression)
    || ts.isSatisfiesExpression(expression)) return rawPostgresOperation(expression.expression, checker, bindings)
  if (!ts.isPropertyAccessExpression(expression) && !ts.isElementAccessExpression(expression)) return
  const field = ts.isPropertyAccessExpression(expression) ? expression.name.text
    : ts.isStringLiteralLike(expression.argumentExpression) ? expression.argumentExpression.text : undefined
  if (!field) return
  const owner = rawPostgresOperation(expression.expression, checker, bindings)
  if (owner === '*' && postgresOperations.has(field)) return field
  if (owner === 'sql' && sqlHelpers.has(field)) return 'sql.' + field
}

export function checkRawPostgresCalls(file: ts.SourceFile, add: AddFinding) {
  if (!file.fileName.startsWith('packages/tooling/hep-deploy/platform-support/store/') && !file.fileName.startsWith('packages/tooling/hep-deploy/')) return
  const bindings = rawPostgresBindings(file)
  if (!bindings.size) return
  // 用单文件符号区分 import 和同名局部参数，不读取依赖或工作区数据。
  const options = { noResolve: true, noLib: true, types: [], allowJs: true }
  const checker = ts.createProgram([file.fileName], options, {
    ...ts.createCompilerHost(options), getSourceFile: path => path === file.fileName ? file : undefined,
    fileExists: path => path === file.fileName, readFile: path => path === file.fileName ? file.text : undefined,
    resolveModuleNames: names => names.map(() => undefined),
  }).getTypeChecker()
  const visit = (node: ts.Node) => {
    const expression = ts.isCallExpression(node) ? node.expression : ts.isTaggedTemplateExpression(node) ? node.tag : undefined
    const operation = expression && rawPostgresOperation(expression, checker, bindings)
    if (operation && operation !== '*') {
      add(file.fileName, `原始 PostgreSQL 操作 ${operation} 应归入 H14，由此入口调用领域合同`, file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1)
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(file, visit)
}
