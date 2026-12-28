export type DshApiFinding = { path: string; message: string; line?: number }

const privateDshPath = String.raw`@deepseek-ai/[^/"']+/(?:src|lib|dist|internal)`
const deepImport = new RegExp(`["']${privateDshPath}(?:/|["'])`, 'u')
const privateDshSpecifier = new RegExp(`^${privateDshPath}(?:/|$)`, 'u')
const transitiveClosure = /\bcreateRequire\s*\(\s*(?:resolveRuntimeRequire|runtimeRequire)\s*\(/
const hashedSelector = /\.(?=[A-Za-z0-9]{0,5}[A-Z0-9])[A-Za-z0-9]{6}_[A-Za-z][A-Za-z0-9_-]*[\s,{>+~]|["']_heroWorkspaceRow["']/

export function isPrivateDshImport(specifier: string) {
  return privateDshSpecifier.test(specifier)
}

export function inspectDshInternals(path: string, source: string): DshApiFinding[] {
  const findings: DshApiFinding[] = []
  for (const [index, line] of source.split('\n').entries()) {
    if (deepImport.test(line) || transitiveClosure.test(line) || hashedSelector.test(line)) {
      findings.push({ path, line: index + 1, message: '改用锁定 DSH 候选版本的公开包导出、配置或 UI 插槽' })
    }
  }
  return findings
}
