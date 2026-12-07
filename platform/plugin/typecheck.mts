import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { reportModuleBindings } from '../extensions/business-module.mts'
import { defaultAssetRoot } from '../paths.mts'

/** TypeScript 与扩展构建共用经过内容摘要核验的业务导出。 */
export function pluginTypePaths(programRoot: string, dataRoot?: string): Record<string, string[]> {
  const { aliases } = dataRoot ? reportModuleBindings(dataRoot) : { aliases: {} }
  return {
    '@deepseek-ai/dsh-session/types': [join(programRoot, 'platform/plugin/node_modules/@deepseek-ai/dsh-session/lib/types/types.d.ts')],
    ...Object.fromEntries(['cordis', 'dsh-session', 'dsh-tools', 'dsh-client-connection', 'dsh-user-approval', 'dsh-typert-protocol'].map(name => [
      '@deepseek-ai/' + name, [join(programRoot, 'platform/plugin/node_modules/@deepseek-ai', name, 'lib/types/index.d.ts')],
    ])),
    '@harness-platform/mcp/*': [join(programRoot, 'platform/plugin/src/mcp/*.ts')],
    ...Object.fromEntries(Object.entries(aliases).map(([name, file]) => [name, [file]])),
  }
}

if (import.meta.main) {
  const programRoot = fileURLToPath(new URL('../../', import.meta.url))
  const compiler = createRequire(import.meta.url).resolve('typescript/lib/tsc.js')
  const temporary = mkdtempSync(join(tmpdir(), 'hep-plugin-check-'))
  try {
    const path = join(temporary, 'tsconfig.json')
    writeFileSync(path, JSON.stringify({
      extends: join(programRoot, 'platform/plugin/tsconfig.json'),
      include: ['platform/plugin/src/**/*.ts', 'platform/plugin/src/**/*.tsx', 'packages/business-host/src/**/*.ts'].map(pattern => join(programRoot, pattern)),
      compilerOptions: { paths: pluginTypePaths(programRoot, defaultAssetRoot()) },
    }), { mode: 0o600 })
    const result = spawnSync(process.execPath, [compiler, '-p', path, ...process.argv.slice(2)], { stdio: 'inherit' })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } finally { rmSync(temporary, { force: true, recursive: true }) }
}
