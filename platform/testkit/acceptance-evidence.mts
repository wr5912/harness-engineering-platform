import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { defaultProgramRoot } from '../paths.mts'

export function openApiEvidencePath(kind: 'browser' | 'springfox', explicitPath?: string): string {
  if (explicitPath !== undefined) return resolve(explicitPath)
  const program = defaultProgramRoot()
  const control = join(dirname(program), '.hep-lab')
  const evidence = existsSync(join(control, 'sources.json')) ? join(control, 'evidence') : join(program, 'evidence')
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  return join(evidence, 'mcp-openapi-https', `${timestamp}-${process.pid}`, kind)
}
