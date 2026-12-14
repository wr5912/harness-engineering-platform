import { rmSync } from 'node:fs'
import { join } from 'node:path'

export function clearSdkOperationInputs(directory: string) {
  try { rmSync(join(directory, 'input.json'), { force: true }) }
  finally {
    try { rmSync(join(directory, 'model-policy.json'), { force: true }) }
    finally { rmSync(join(directory, 'control-result.json'), { force: true }) }
  }
}
