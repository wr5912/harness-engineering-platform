import { spawnSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { reportModuleBindings } from '../extensions/business-module.mts'
import { defaultAssetRoot } from '../paths.mts'
import { createWorkspaceOperation } from '../workspace-scratch.mts'

/** TypeScript 与扩展构建共用经过内容摘要核验的业务导出。 */
export function pluginTypePaths(programRoot: string, dataRoot?: string): Record<string, string[]> {
  const { aliases } = dataRoot ? reportModuleBindings(dataRoot) : { aliases: {} }
  return {
    '@harness-platform/mcp/*': [join(programRoot, 'platform/plugin/src/mcp/*.ts')],
    ...Object.fromEntries(Object.entries(aliases).map(([name, file]) => [name, [file]])),
  }
}

if (import.meta.main) {
  const programRoot = fileURLToPath(new URL('../../', import.meta.url))
  const compiler = createRequire(import.meta.url).resolve('typescript/lib/tsc.js')
  const temporary = createWorkspaceOperation(programRoot, 'dsh-typecheck')
  try {
    const path = join(temporary, 'tsconfig.json')
    writeFileSync(path, JSON.stringify({
      extends: join(programRoot, 'platform/plugin/tsconfig.json'),
      compilerOptions: { paths: pluginTypePaths(programRoot, defaultAssetRoot()) },
    }), { mode: 0o600 })
    const result = spawnSync(process.execPath, [compiler, '-p', path, ...process.argv.slice(2)], {
      stdio: 'inherit', env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } finally { rmSync(temporary, { force: true, recursive: true }) }
}
