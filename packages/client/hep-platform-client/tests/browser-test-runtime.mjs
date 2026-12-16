import { createRequire } from 'node:module'

export const browserTestRequire = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
export const { build } = browserTestRequire('esbuild')
