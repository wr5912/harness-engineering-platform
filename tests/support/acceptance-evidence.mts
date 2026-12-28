import { dirname, join, resolve } from 'node:path'
import { defaultProgramRoot, isHepLabRoot } from '../../packages/host/hep-context/contracts/paths.ts'

export function openApiEvidencePath(kind: 'browser' | 'springfox', explicitPath?: string): string {
  if (explicitPath !== undefined) return resolve(explicitPath)
  const program = defaultProgramRoot()
  const control = dirname(program)
  const evidence = isHepLabRoot(control) ? join(control, '.hep/evidence') : join(program, 'evidence')
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  return join(evidence, 'mcp-openapi-https', `${timestamp}-${process.pid}`, kind)
}
