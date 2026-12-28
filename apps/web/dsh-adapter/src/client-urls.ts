import ts from 'typescript'

interface Scope { names?: Set<string>; parent?: Scope; functionScope: boolean }
interface Edit { position: number; end?: number; text: string }
interface UrlArgument { argument: ts.Expression; scope: Scope; binding?: string }
const globals = new Set(['fetch', 'Worker', 'window', 'globalThis'])

function addBinding(name: string, scope: Scope) {
  if (globals.has(name)) (scope.names ??= new Set()).add(name)
}

function browserBinding(expression: ts.Expression, name: string): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text === name ? name : undefined
  if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== name || !ts.isIdentifier(expression.expression)) return
  const qualifier = expression.expression.text
  return qualifier === 'window' || qualifier === 'globalThis' ? qualifier : undefined
}

function globalIn(scope: Scope | undefined, name: string): boolean {
  for (let current = scope; current; current = current.parent) if (current.names?.has(name)) return false
  return true
}

function applyEdits(source: string, edits: Edit[]): string {
  let tail = source.length
  const chunks: string[] = []
  for (const edit of edits.sort((a, b) => b.position - a.position)) {
    chunks.push(source.slice(edit.end ?? edit.position, tail), edit.text)
    tail = edit.position
  }
  chunks.push(source.slice(0, tail))
  return chunks.reverse().join('')
}

function bind(name: ts.BindingName, scope: Scope): void {
  if (ts.isIdentifier(name)) addBinding(name.text, scope)
  else for (const item of name.elements) if (ts.isBindingElement(item)) bind(item.name, scope)
}

function scopeFor(node: ts.Node, parent: Scope): Scope {
  if (ts.isFunctionLike(node)) {
    const scope: Scope = { parent, functionScope: true }
    for (const parameter of node.parameters) bind(parameter.name, scope)
    if (ts.isFunctionExpression(node) && node.name) addBinding(node.name.text, scope)
    return scope
  }
  if (ts.isBlock(node) || ts.isCatchClause(node) || ts.isForStatement(node)
    || ts.isForInStatement(node) || ts.isForOfStatement(node) || ts.isCaseBlock(node)) return { parent, functionScope: false }
  return parent
}

function variableScope(parent: ts.Node | undefined, scope: Scope): Scope {
  if (!parent || !ts.isVariableDeclarationList(parent) || parent.flags & ts.NodeFlags.BlockScoped) return scope
  let owner = scope
  while (!owner.functionScope && owner.parent) owner = owner.parent
  return owner
}

export function transformClientUrls(source: string): string {
  const file = ts.createSourceFile('client.js', source, {
    languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
  }, false, ts.ScriptKind.JS)
  const edits: Edit[] = []
  const urls: UrlArgument[] = []
  function collectEdit(node: ts.Node, scope: Scope) {
    if (ts.isPropertyAssignment(node) && ts.isStringLiteralLike(node.name) && ts.isStringLiteralLike(node.initializer)
      && ['chat.deepDiving', 'chat.deepDivingFor'].includes(node.name.text) && node.initializer.text.startsWith('深度求索中')) {
      edits.push({ position: node.initializer.getStart(file), end: node.initializer.end,
        text: JSON.stringify(node.initializer.text.replace(/^深度求索中/, '思考中')) })
    } else if (ts.isCallExpression(node)) {
      const argument = node.arguments[0]
      if (!argument || ts.isSpreadElement(argument)) return
      const binding = browserBinding(node.expression, 'fetch')
      if (binding) urls.push({ argument, scope, binding })
      else if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'addModule'
        && ts.isPropertyAccessExpression(node.expression.expression) && node.expression.expression.name.text === 'audioWorklet') {
        urls.push({ argument, scope })
      }
    } else if (ts.isNewExpression(node)) {
      const binding = browserBinding(node.expression, 'Worker')
      const argument = node.arguments?.[0]
      if (binding && argument && !ts.isSpreadElement(argument)) urls.push({ argument, scope, binding })
    }
  }
  function visit(node: ts.Node, scope: Scope, parent?: ts.Node): void {
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) addBinding(node.name.text, scope)
    scope = scopeFor(node, scope)
    if (ts.isVariableDeclaration(node)) bind(node.name, variableScope(parent, scope))
    if (ts.isImportClause(node) && node.name) addBinding(node.name.text, scope)
    if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) addBinding(node.name.text, scope)
    collectEdit(node, scope)
    ts.forEachChild(node, child => visit(child, scope, node))
  }
  visit(file, { functionScope: true })

  let helper = '__harnessSiteUrl'
  while (source.includes(helper)) helper += '_'
  for (const { argument, scope, binding } of urls) {
    if (binding && !globalIn(scope, binding)) continue
    edits.push({ position: argument.getStart(file), text: `${helper}(` }, { position: argument.end, text: ')' })
  }
  if (!edits.length) return source
  const code = applyEdits(source, edits).replace(/^\s*\/\/[#@] sourceMappingURL=[^\r\n]*$/gm, '')
  return `((browser)=>{function ${helper}(input){
    const {URL,Request,document}=browser;
    const base=new URL(document.baseURI);
    const text=input instanceof Request?input.url:input instanceof URL?input.href:input;
    if(typeof text!=='string')return input;
    const url=new URL(text,base);
    if(url.origin!==base.origin||!/^\\/(?:api|mcp|plugins|voice-mode|openai-codex)(?:\\/|$)/.test(url.pathname))return input;
    url.pathname=base.pathname.replace(/\\/$/,'')+url.pathname;
    return input instanceof Request?new Request(url,input):url.href;
  }\n(()=>{\n${code}\n})();\n})(globalThis);\n`
}
