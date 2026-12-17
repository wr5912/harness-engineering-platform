import { createHash } from 'node:crypto'
import type { LfxBundle } from './composition-runtime.ts'

export const lfxDigest = (bundle: LfxBundle) => createHash('sha256').update(JSON.stringify(bundle)).digest('hex')
