import { resolve } from 'node:path'
import { assertStandardRuntimeDependencies } from './agent/dependencies.mts'
import { assertStandardRuntimeImage } from './standard-runtime-validation.mts'

const [program, data, arch, target] = process.argv.slice(2)
if (!program || !data) throw new Error('需要 program-root 和 data-root')
if (target) {
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('需要 amd64 或 arm64')
  console.log(JSON.stringify(assertStandardRuntimeImage(resolve(program), resolve(data), arch, target.startsWith('sha256:') ? { id: target } : { tag: target })))
} else console.log(JSON.stringify(assertStandardRuntimeDependencies(resolve(program), resolve(data))))
