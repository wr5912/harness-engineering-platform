import { spawnSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { reportModuleBindings } from '../../../host/hep-assets/contracts/business-module.ts'
import { defaultAssetRoot } from '../../../host/hep-context/contracts/paths.ts'
import { workflowImports } from '@harness-engineering-platform/hep-mcp/workflow-imports'
import { nativePlugins, platformPluginTypeSources } from '../../../host/hep-context/contracts/plugin-catalog.ts'
import { linkNativeManagementPackagePeers } from '../profile/native-package-links.mts'
import { businessPackageSources } from '../build/business-packages.mts'
import { allocateDshWork } from './scratch.mts'

const sourceProgramRoot = fileURLToPath(new URL('../../../../', import.meta.url))

export function pluginTypePaths(programRoot: string, dataRoot?: string): Record<string, string[]> {
  const { aliases } = dataRoot ? reportModuleBindings(dataRoot) : { aliases: {} }
  const platformSources = platformPluginTypeSources(programRoot)
  businessPackageSources(programRoot, platformSources)
  return {
    '@deepseek-ai/dsh-api-settings-controller/types': [join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/@deepseek-ai/dsh-api-settings-controller/lib/types/types.d.ts')],
    '@deepseek-ai/dsh-session/types': [join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/@deepseek-ai/dsh-session/lib/types/types.d.ts')],
    ...Object.fromEntries(['cordis', 'dsh-session', 'dsh-tools', 'dsh-client-connection', 'dsh-user-approval', 'dsh-typert-protocol', 'schemastery'].map(name => [
      '@deepseek-ai/' + name, [join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/@deepseek-ai', name, 'lib/types/index.d.ts')],
    ])),
    '@deepseek-ai/*/client': [join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/@deepseek-ai/*/lib/types/client/index.d.ts')],
    '@deepseek-ai/*': ['*/lib/types/index.d.ts', '*/lib/types/client/index.d.ts', '*'].map(path => join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/@deepseek-ai', path)),
    'react': [join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/@types/react/index.d.ts')],
    'react-dom': [join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/@types/react-dom/index.d.ts')],
    'react-dom/server': [join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/@types/react-dom/server.d.ts')],
    'react/jsx-runtime': [join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/@types/react/jsx-runtime.d.ts')],
    ...platformSources,
    ...Object.fromEntries(Object.entries(workflowImports(programRoot, dataRoot).aliases).map(([name, file]) =>
      name === '@harness-platform/mcp' ? [`${name}/*`, [join(file, '*.ts')]] : [name, [file]])),
    ...Object.fromEntries(Object.entries(aliases).map(([name, file]) => [name, [file]])),
  }
}

if (import.meta.main) {
  const programRoot = sourceProgramRoot
  const options = process.argv.slice(2)
  const selectPackage = options[0] === '--package'
  const packageId = selectPackage ? options.splice(0, 2)[1] : undefined
  const plugin = selectPackage ? nativePlugins(programRoot).find(node => node.id === packageId) : undefined
  if (selectPackage && !plugin) throw Error('请为 --package 指定机器目录中的插件编号')
  const base = plugin ? join(programRoot, plugin.directory, 'tsconfig.json') : join(programRoot, 'tsconfig.platform.json')
  linkNativeManagementPackagePeers(programRoot)
  const compiler = createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json')).resolve('typescript/lib/tsc.js')
  const temporary = allocateDshWork(programRoot, 'program', 'dsh-typecheck')
  try {
    const path = join(temporary, 'tsconfig.json')
    writeFileSync(path, JSON.stringify({
      extends: base,
      compilerOptions: {
        paths: pluginTypePaths(programRoot, defaultAssetRoot()),
        ...(plugin ? { typeRoots: [join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/@types')] } : {}),
      },
    }), { mode: 0o600 })
    const result = spawnSync(process.execPath, [compiler, '-p', path, ...options], {
      stdio: 'inherit', env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } finally { rmSync(temporary, { force: true, recursive: true }) }
}
