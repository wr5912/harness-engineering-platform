import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, lstatSync, linkSync, mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HasModifiers, Node, SourceFile } from '../../platform-support/plugin/node_modules/typescript/lib/typescript.js'

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
// 固定旧包缺少角色声明，按已验原件内容保留原装配，不从插件名称推断。
const legacyPlatformOnlyDigests = new Set([
  '03ae9192d873b7b523a16265938f966d0808a341802e48f633ae9c4686bd2acb',
  '0e5987238ea4040dcebada665a968970d49cd44114233ff4f42b26b69ea8b142',
  '170dedeb716546ecb45389e6a99404077ae5bd32e77980eac039bdd82beea8d2',
  '24ab08ddbf1c52edd45b618ad12ab40851b0ae4f567dc10fc83746168c86e306',
  '46f791a38e1eeae5a4a66912434e6274026d66075c17e1c6a6ead6268b254009',
  '506fe55ff1a9e171f2c97bb8aa1805c72e21bfbf92d70b65de0177769cefde45',
  '583a544bcd8cde20e53dcc99cb9585cd8de477d2b37f5feb2ecf236b5eeb946d',
  '5e634a52600e06068e9748882bfff46cc05cef56886ea91b933049b7c690d180',
  '65a66a026fc044c78032fb0bd97f2d10c3e71e25ffce5ef3b52483cda35b1b46',
  '6afc823500d3c6333088f879d183f927dfed4d7f19e11f2fff4b3be5be50504b',
  'a6c186c4492372c25941103d2a85ae210c642fd3ae99155252f4e8b58f746813',
  'a74074650ba6c2e37f9c616c50f75c26d6242491fbc8bddbf2285ca2d2ad6cfe',
  'a96653d12bee117a6ab0079e0143a377d21350c18a301972ee1821482de036a3',
  'b1878e9a98515d13e650bb091cf465686de22baa5642c4a4bd3b4967e6fce0b0',
  'c64506f8ecde111ea3e1c55b9c83a59b4a569b2e618341629a73ed90aac9cceb',
  'd24b41d24a1338c289b70ac9d70308f29081b20ff0a8fd767fe42144e7c896f7',
  'ebfee780bb8877ce63a22409b8d5a5f4772a23f509d767aa2adcd55cea9cd59f',
])

type TypeScript = typeof import('../../platform-support/plugin/node_modules/typescript/lib/typescript.js')
type Edit = { start: number; end: number; content: string }

function namedExport(ts: TypeScript, node: HasModifiers) {
  const modifiers = ts.getModifiers(node)
  return modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword)
    && !modifiers.some(item => item.kind === ts.SyntaxKind.DefaultKeyword)
}

function exportedVariables(ts: TypeScript, file: SourceFile) {
  return file.statements.filter(ts.isVariableStatement)
    .filter(statement => namedExport(ts, statement))
    .flatMap(statement => statement.declarationList.declarations)
}

function standaloneRole(ts: TypeScript, file: SourceFile) {
  const declarations = exportedVariables(ts, file)
    .filter(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === 'standaloneProjection')
  const [entry] = declarations
  if (!entry) return undefined
  const value = entry.initializer
  if (declarations.length !== 1 || !(entry.parent.flags & ts.NodeFlags.Const) || !value || !ts.isStringLiteral(value)
    || !['native-v1', 'platform-only-v1'].includes(value.text)) {
    throw new Error('standaloneProjection 必须是唯一的导出常量 native-v1 或 platform-only-v1')
  }
  return value.text
}

function explicitPlatformEdits(ts: TypeScript, file: SourceFile): Edit[] {
  const apply = file.statements.filter(ts.isFunctionDeclaration)
    .find(statement => statement.name?.text === 'apply' && namedExport(ts, statement))?.body
  const inject = exportedVariables(ts, file).find(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === 'inject')
  const defaultEntry = file.statements.some(statement => ts.isExportAssignment(statement)
    || ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some(item => item.kind === ts.SyntaxKind.DefaultKeyword))
  if (defaultEntry || !apply || inject && (!inject.initializer || !ts.isArrayLiteralExpression(inject.initializer))) {
    throw new Error('platform-only-v1 需要直接导出的 apply 函数与可选静态 inject 数组')
  }
  const edits = [{ start: apply.getStart(file), end: apply.end, content: '{}' }]
  if (inject?.initializer) edits.push({ start: inject.initializer.getStart(file), end: inject.initializer.end, content: '[]' })
  return edits
}

/** 按业务模块声明准备独立装配，保留冻结源文件及其原生行为。 */
export function projectStandaloneBoundary(source: string, programRoot: string): { content: string; changed: boolean } {
  const usesPlatformRuntime = source.includes('businessRuntime')
  if (!usesPlatformRuntime && !source.includes('standaloneProjection')) return { content: source, changed: false }
  const ts = createRequire(process.env.STANDALONE_RUNTIME ? join(process.env.STANDALONE_RUNTIME, 'package.json') : join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('typescript') as TypeScript
  const file = ts.createSourceFile('managed.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const role = standaloneRole(ts, file)
  if (role === 'native-v1' || (!role && !usesPlatformRuntime)) return { content: source, changed: false }
  const explicit = role === 'platform-only-v1'
  const platformOnly = !explicit && legacyPlatformOnlyDigests.has(sha(source))
  const edits: Edit[] = explicit ? explicitPlatformEdits(ts, file) : []
  function project(node: Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'inject'
      && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
      const values = node.initializer.elements.filter(item => !(ts.isStringLiteral(item) && item.text === 'businessRuntime'))
      edits.push({ start: node.initializer.getStart(file), end: node.initializer.end,
        content: platformOnly ? '[]' : `[${values.map(item => item.getText(file)).join(', ')}]` })
    }
    if (ts.isFunctionDeclaration(node) && node.body) {
      if (platformOnly && node.name?.text === 'apply') edits.push({ start: node.body.getStart(file), end: node.body.end, content: '{}' })
      else if (node.name?.text === 'runtimeGroupConnection' && node.body.getText(file).includes('businessRuntime')) {
        edits.push({ start: node.body.getStart(file), end: node.body.end, content: `{
  const group = config.connections?.runtimeGroup
  const manager = ctx.mcpSessionManager
  return { groupUrl: manager.groupUrl(group.id), fetch: manager.groupFetch(group.id, sessionId) }
}` })
      }
    }
    ts.forEachChild(node, project)
  }
  if (!explicit) project(file)
  let content = source
  for (const edit of edits.sort((a, b) => b.start - a.start)) content = content.slice(0, edit.start) + edit.content + content.slice(edit.end)
  return { content, changed: content !== source }
}

export function stageManagedProjections(staging: string, programRoot: string) {
  const managed = join(staging, 'assets/managed'), projected = join(staging, 'runtime/projections/managed')
  const changes: Array<{ path: string; content: string; sourceSha256: string; exportSha256: string }> = []
  function inspect(directory: string, rel = '') {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') inspect(join(directory, entry.name), name) }
      else if (entry.isFile() && /\.[mc]?js$/.test(entry.name)) {
        const bytes = readFileSync(join(directory, entry.name))
        const result = projectStandaloneBoundary(bytes.toString('utf8'), programRoot)
        if (result.changed) changes.push({ path: name, content: result.content, sourceSha256: sha(bytes), exportSha256: sha(result.content) })
      }
    }
  }
  inspect(managed)
  rmSync(projected, { recursive: true, force: true })
  if (!changes.length) {
    rmSync(join(staging, 'runtime/managed-projection.json'), { force: true })
    return []
  }
  function linkTree(source: string, target: string) {
    mkdirSync(target, { recursive: true })
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      const from = join(source, entry.name), to = join(target, entry.name)
      if (entry.isDirectory()) linkTree(from, to)
      else if (entry.isSymbolicLink()) symlinkSync(readlinkSync(from), to)
      else if (entry.isFile()) linkSync(from, to)
      else throw new Error('部署投影只支持普通文件与依赖符号链接')
    }
  }
  linkTree(managed, projected)
  for (const change of changes) {
    const target = join(projected, change.path), temporary = `${target}.projection-${process.pid}`
    writeFileSync(temporary, change.content, { mode: lstatSync(join(managed, change.path)).mode & 0o777 })
    renameSync(temporary, target) // 原子替换打断硬链接，冻结原件不被改写。
  }
  const records = changes.map(({ content: _content, ...value }) => ({ ...value, sourcePath: `assets/managed/${value.path}`, projectedPath: `runtime/projections/managed/${value.path}` }))
  writeFileSync(join(staging, 'runtime/managed-projection.json'), JSON.stringify({ schemaVersion: 1, rule: 'standalone-deployment-boundary-v1', files: records }, null, 2) + '\n')
  return records
}
