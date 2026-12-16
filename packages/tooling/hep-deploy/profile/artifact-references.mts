import { lstatSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { nativeManagementPackages, nativePlugins, platformSupportSources, pluginCatalogSourcePath, programPluginCatalogFile,
  readOptionalProgramPluginCatalog } from '../../../host/hep-context/contracts/plugin-catalog.ts'
import { retiredAggregateSpecifiers } from '../../../host/hep-context/contracts/plugin-retirement.ts'

export type JavaScriptParser = typeof import('../platform-support/plugin/node_modules/typescript/lib/typescript.js')
type JavaScriptNode = import('../platform-support/plugin/node_modules/typescript/lib/typescript.js').Node
type JavaScriptSource = ReturnType<JavaScriptParser['createSourceFile']>

export function compiledModuleReferences(parser: JavaScriptParser, tree: JavaScriptSource) {
  const references = new Set<string>()
  function visit(node: JavaScriptNode) {
    let specifier
    if (parser.isImportDeclaration(node) || parser.isExportDeclaration(node)) specifier = node.moduleSpecifier
    else if (parser.isCallExpression(node) && (node.expression.kind === parser.SyntaxKind.ImportKeyword
      || parser.isIdentifier(node.expression) && node.expression.text === 'require')) specifier = node.arguments[0]
    if (specifier && parser.isStringLiteralLike(specifier)) references.add(specifier.text)
    parser.forEachChild(node, visit)
  }
  visit(tree)
  return references
}

const legacyStoreDirectory = 'packages/tooling/hep-deploy/platform-support/store'
const legacyResearchSources = ['packages/host/hep-compute-variants/tools/inspect-source.mts', 'packages/host/hep-compute-variants/tools/kev-training-provider.mts']

function legacyResearchReferences(parser: JavaScriptParser, tree: JavaScriptSource, missing: Set<string>) {
  const pathJoin = new Set<string>()
  for (const statement of tree.statements) {
    if (!parser.isImportDeclaration(statement) || !parser.isStringLiteralLike(statement.moduleSpecifier)
      || statement.moduleSpecifier.text !== 'node:path') continue
    const bindings = statement.importClause?.namedBindings
    if (!bindings || !parser.isNamedImports(bindings)) continue
    for (const entry of bindings.elements) {
      if ((entry.propertyName ?? entry.name).text === 'join') pathJoin.add(entry.name.text)
    }
  }
  const references = new Set<string>()
  function visit(node: JavaScriptNode) {
    if (parser.isCallExpression(node) && parser.isIdentifier(node.expression) && pathJoin.has(node.expression.text)
      && node.arguments.length === 2) {
      const path = node.arguments[1]
      if (parser.isStringLiteralLike(path) && missing.has(path.text)) references.add(path.text)
    }
    parser.forEachChild(node, visit)
  }
  if (pathJoin.size) visit(tree)
  return [...references]
}

function compiledCallArguments(parser: JavaScriptParser, node: JavaScriptNode | undefined, callee: string) {
  if (node && parser.isCallExpression(node) && node.expression.getText() === callee) return node.arguments
}

function legacyStoreLoader(parser: JavaScriptParser, statements: readonly JavaScriptNode[]) {
  const loader = statements.filter(parser.isFunctionDeclaration).find(item => item.name?.text === 'importStore')
  const statement = loader?.body?.statements[0]
  if (loader?.body?.statements.length !== 1 || !statement || !parser.isReturnStatement(statement)) return false
  const entry = compiledCallArguments(parser, statement.expression, 'import')?.[0]
  if (!entry || !parser.isPropertyAccessExpression(entry) || entry.name.text !== 'href') return false
  const url = compiledCallArguments(parser, entry.expression, 'pathToFileURL')?.[0]
  const args = compiledCallArguments(parser, url, 'join')
  return args?.length === 2 && args[0].getText() === 'rawRoot' && args[1].getText() === 'file'
}

function legacyStoreReferences(parser: JavaScriptParser, tree: JavaScriptSource) {
  // 旧 H14 在持久化工厂内从所选程序根装载旧 Store，缺件会阻断整个工厂。
  const factory = tree.statements.filter(parser.isFunctionDeclaration).find(item => item.name?.text === 'createPlatformPersistence')
  const statements = factory?.body?.statements ?? []
  if (!legacyStoreLoader(parser, statements)) return []
  const declarations = statements.flatMap(item => parser.isVariableStatement(item) ? item.declarationList.declarations : [])
  const root = declarations.find(item => item.name.getText() === 'rawRoot')
  const args = compiledCallArguments(parser, root?.initializer, 'join')
  if (args?.length !== 2 || args[0].getText() !== 'scope().programRoot'
    || !parser.isStringLiteralLike(args[1]) || args[1].text !== legacyStoreDirectory) return []
  return declarations.flatMap(({ initializer }) => {
    if (!initializer || !parser.isAwaitExpression(initializer)) return []
    const [entries] = compiledCallArguments(parser, initializer.expression, 'Promise.all') ?? []
    if (!entries || !parser.isArrayLiteralExpression(entries)) return []
    return entries.elements.flatMap(entry => {
      const [name] = compiledCallArguments(parser, entry, 'importStore') ?? []
      return name && parser.isStringLiteralLike(name) ? [`${legacyStoreDirectory}/${name.text}`] : []
    })
  })
}

function retiredStoreSources(programRoot: string): Set<string> {
  const nodes = readOptionalProgramPluginCatalog(programRoot)?.nodes ?? []
  return new Set(nodes.flatMap(node => node.ownership?.retiredSources ?? [])
    .filter(path => dirname(path) === legacyStoreDirectory && path.endsWith('.mts')))
}

function unresolvedStoreReferences(programRoot: string, references: string[], retired: Set<string>, staged: boolean) {
  const unresolved: string[] = []
  for (const target of references.filter(path => retired.has(path))) {
    if (!statSync(join(programRoot, target), { throwIfNoEntry: false })?.isFile()) unresolved.push(`${target} (ERR_MODULE_NOT_FOUND)`)
    else if (staged) unresolved.push(`${target} (RETIRED_STORE_SOURCE)`)
  }
  return unresolved
}

function unresolvedAggregateReferences(parser: JavaScriptParser, tree: JavaScriptSource, file: string, retired: Set<string>,
  compatibility: Set<string>, staged: boolean) {
  const fromArtifact = createRequire(file)
  const unresolved: string[] = []
  for (const specifier of compiledModuleReferences(parser, tree)) {
    const relativeSupport = compatibility.size && /^\.\.?\//.test(specifier)
      && compatibility.has(resolve(dirname(file), specifier.split(/[?#]/, 1)[0]))
    if (relativeSupport || compatibility.has(specifier)) {
      unresolved.push(`${specifier} (RETIRED_AGGREGATE_EXPORT)`)
      continue
    }
    if (!retired.has(specifier)) continue
    try {
      fromArtifact.resolve(specifier)
      if (staged) unresolved.push(`${specifier} (RETIRED_AGGREGATE_EXPORT)`)
    }
    catch (error) { unresolved.push(`${specifier} (${(error as NodeJS.ErrnoException).code ?? 'MODULE_RESOLUTION_FAILED'})`) }
  }
  return unresolved
}

function managementArtifactFiles(programRoot: string, native: ReturnType<typeof nativePlugins>, staged?: ReadonlyMap<string, string>) {
  const paths = new Set(native.flatMap(node => [node.nodeOutput, ...[...node.entries, ...node.privateEntries].map(entry => entry.output)]))
  if (!staged) {
    for (const entry of platformSupportSources(programRoot)) paths.add('packages/tooling/hep-deploy/platform-support/plugin/lib/' + entry.entry + '.js')
    return [...paths].map(path => {
      const file = join(programRoot, path)
      return [file, file] as const
    })
  }
  return [...staged].filter(([file]) => {
    const path = relative(programRoot, file)
    return paths.has(path) || /^packages\/tooling\/hep-deploy\/platform-support\/plugin\/lib\/[A-Za-z0-9_-]+\.js$/.test(path)
  })
}

function candidateCompatibilityReferences(programRoot: string, staged: boolean) {
  if (!staged || programPluginCatalogFile(programRoot) !== join(programRoot, pluginCatalogSourcePath)) return
  return new Set(platformSupportSources(programRoot).flatMap(({ specifier, entry }) =>
    [specifier, join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib', entry + '.js')]))
}

export function unresolvedManagementArtifactReferences(programRoot: string, stagedArtifacts?: ReadonlyMap<string, string>): string[] {
  const staged = stagedArtifacts !== undefined
  const candidateCompatibility = candidateCompatibilityReferences(programRoot, staged)
  const compatibility = candidateCompatibility ?? new Set<string>()
  const retired = retiredAggregateSpecifiers(programRoot)
  const storeSources = retiredStoreSources(programRoot)
  const missingResearch = new Set(legacyResearchSources.filter(path => !statSync(join(programRoot, path), { throwIfNoEntry: false })?.isFile()))
  if (!compatibility.size && !retired.size && !storeSources.size && !missingResearch.size) return []
  const native = candidateCompatibility ? nativePlugins(programRoot) : nativeManagementPackages(programRoot)
  const persistenceOutput = native.find(node => node.id === 'H14')?.nodeOutput
  const unresolved: string[] = []
  let parser: JavaScriptParser | undefined
  for (const [file, artifact] of managementArtifactFiles(programRoot, native, stagedArtifacts)) {
    if (!lstatSync(artifact, { throwIfNoEntry: false })?.isFile()) continue
    const path = relative(programRoot, file)
    const source = readFileSync(artifact, 'utf8')
    const checkStore = storeSources.size > 0 && path === persistenceOutput && source.includes(legacyStoreDirectory)
    const checkResearch = [...missingResearch].some(target => source.includes(target))
    if (!compatibility.size && !checkStore && !checkResearch && ![...retired].some(specifier => source.includes(specifier))) continue
    parser ??= createRequire(new URL('../platform-support/plugin/package.json', import.meta.url))('typescript') as JavaScriptParser
    const tree = parser.createSourceFile(file, source, parser.ScriptTarget.Latest, true, parser.ScriptKind.JS)
    const missing = unresolvedAggregateReferences(parser, tree, file, retired, compatibility, staged)
    const storeImports = checkStore ? legacyStoreReferences(parser, tree) : []
    missing.push(...unresolvedStoreReferences(programRoot, storeImports, storeSources, staged))
    const missingSources = checkResearch ? legacyResearchReferences(parser, tree, missingResearch) : []
    missing.push(...missingSources.map(target => `${target} (ERR_MODULE_NOT_FOUND)`))
    unresolved.push(...missing.map(target => `${path} → ${target}`))
  }
  return unresolved
}
