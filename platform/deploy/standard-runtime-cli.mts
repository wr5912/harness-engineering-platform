import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { assertStandardRuntimeDependencies } from './agent/dependencies.mts'
import { assertStandardRuntimeImage } from './standard-runtime.mts'

const { values, positionals } = parseArgs({ allowPositionals: true, options: { agent: { type: 'string' } } })
const [program, data, arch, target] = positionals
if (!program || !data || positionals.length > 4) throw new Error('需要 program-root 和 data-root')
if (target) {
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('需要 amd64 或 arm64')
  console.log(JSON.stringify(assertStandardRuntimeImage(resolve(program), resolve(data), arch, target.startsWith('sha256:') ? { id: target } : { tag: target }, values.agent)))
} else console.log(JSON.stringify(assertStandardRuntimeDependencies(resolve(program), resolve(data), { source: values.agent })))
