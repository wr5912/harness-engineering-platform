import { createRequire } from 'node:module'

const require = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
export const { build } = require('esbuild')
