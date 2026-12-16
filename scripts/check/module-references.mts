import ts from 'typescript'

function importedTypeOnly(clause: ts.ImportClause | undefined) {
  if (clause?.isTypeOnly) return true
  const bindings = clause?.namedBindings
  return !clause?.name && bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0
    && bindings.elements.every(element => element.isTypeOnly)
}

function exportedTypeOnly(node: ts.ExportDeclaration) {
  if (node.isTypeOnly) return true
  const clause = node.exportClause
  return clause && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every(element => element.isTypeOnly)
}

export function moduleReferences(file: ts.SourceFile) {
  const references: { at: ts.StringLiteralLike; typeOnly: boolean }[] = []
  const add = (value: ts.Node | undefined, typeOnly = false) => {
    if (value && ts.isStringLiteralLike(value)) references.push({ at: value, typeOnly })
  }
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      add(node.moduleSpecifier, importedTypeOnly(node.importClause))
    } else if (ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier, exportedTypeOnly(node))
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal, true)
    } else if (ts.isExternalModuleReference(node)) {
      add(node.expression, ts.isImportEqualsDeclaration(node.parent) && node.parent.isTypeOnly)
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
      add(node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return references
}
