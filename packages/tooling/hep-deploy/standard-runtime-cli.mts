import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { assertStandardRuntimeDependencies } from './agent/dependencies.mts'
import { assertStandardRuntimeImage } from './standard-runtime.mts'

const { values, positionals } = parseArgs({ allowPositionals: true, options: { agent: { type: 'string' } } })
const [program, data, arch, target] = positionals
if (!program || !data || positionals.length > 4) throw new Error('需要 program-root 和 data-root')
const programRoot = resolve(program), dataRoot = resolve(data)
function verify() {
  if (!target) return assertStandardRuntimeDependencies(programRoot, dataRoot, { source: values.agent })
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('需要 amd64 或 arm64')
  const reference = target.startsWith('sha256:') ? { id: target } : { tag: target }
  return assertStandardRuntimeImage(programRoot, dataRoot, arch, reference, values.agent)
}
const receipt = verify()
console.error(`C-DEP-06 ${receipt.scope} ${receipt.agents.join('、')}`)
console.log(JSON.stringify(receipt))
