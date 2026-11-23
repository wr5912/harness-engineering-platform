import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { assertStandardRuntimeDependencies } from './agent/dependencies.mts'
import { assertStandardRuntimeImage } from './standard-runtime.mts'
import { readRuntimeRole } from '../../runtime/adapters/dsh-container/runtime-role.mts'

const { values, positionals } = parseArgs({ allowPositionals: true, options: { agent: { type: 'string' }, 'runtime-role': { type: 'string' } } })
const [program, data, arch, target] = positionals
const role = values['runtime-role'] ? readRuntimeRole(values['runtime-role']) : undefined
if (!program || !data || positionals.length > 4) throw new Error('需要 program-root 和 data-root')
const programRoot = resolve(program), dataRoot = resolve(data)
function verify() {
  if (!target) return assertStandardRuntimeDependencies(programRoot, dataRoot, { source: values.agent, role })
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('需要 amd64 或 arm64')
  const reference = target.startsWith('sha256:') ? { id: target } : { tag: target }
  return assertStandardRuntimeImage(programRoot, dataRoot, arch, { ...reference, role }, values.agent)
}
const receipt = verify()
console.error(`C-DEP-06 ${receipt.scope} ${receipt.agents.join('、')}`)
console.log(JSON.stringify(receipt))
