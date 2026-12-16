import { createRequire } from 'node:module'

export const browserTestRequire = createRequire(new URL('../../../../platform/plugin/package.json', import.meta.url))
export const { build } = browserTestRequire('esbuild')
