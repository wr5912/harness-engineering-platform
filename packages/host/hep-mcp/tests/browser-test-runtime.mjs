import { createRequire } from 'node:module'

const require = createRequire(new URL('../../../../platform/plugin/package.json', import.meta.url))
export const { build } = require('esbuild')
