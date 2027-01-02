import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

/** 更新期间从安装状态读取自包含执行器，避免加载正在替换的模块。 */
export function buildPlatformUpdateExecutable(source: 'platform-update-worker' | 'platform-update-boot') {
  const require = createRequire(new URL('./platform-support/plugin/package.json', import.meta.url))
  const esbuild: typeof import('esbuild') = require('esbuild')
  const result = esbuild.buildSync({
    entryPoints: [fileURLToPath(new URL(`./${source}.mts`, import.meta.url))],
    bundle: true, platform: 'node', format: 'esm', target: 'node24', write: false, logLevel: 'silent',
    define: { 'import.meta.main': 'false' },
    external: ['pg-native', '*.node'],
    banner: { js: "import { createRequire as requireForUpdate } from 'node:module'; const require = requireForUpdate(import.meta.url);" },
    legalComments: 'inline',
  })
  return result.outputFiles[0].text
}
