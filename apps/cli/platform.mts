import { platformCommandWithLayoutLock } from '../../packages/tooling/hep-deploy/platform-lifecycle.mts'

void platformCommandWithLayoutLock().then(code => { process.exitCode = code }).catch(error => {
  console.error(`dsh-platform: ${error.message}`)
  process.exitCode = error.exitCode ?? 1
})
