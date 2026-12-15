import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { preparedBuildNpm } from '../../../platform/build-env.mts'
import { readRuntimeRole, runtimeDependenciesForRole, standaloneNativeHomeVersion } from './runtime-role.mts'
import type { RuntimeRole } from './runtime-role.mts'

export const runtimeFiles = ['standalone-bootstrap.js', 'standalone-plugin.js', 'standalone-bridge.js', 'standalone-connection.js', 'standalone-knowledge.js', 'model-binding-runtime.js']
export const sdkFiles = ['sdk-runner.mts', 'sdk-preset.mts', 'sdk-profile.patch.yml', 'sdk-module-links.mts', 'prepare-verification-home.mjs', 'runtime-packages.mjs', 'profile-bundles.mjs', 'runtime-environment.mts']
export function stageStandalone(target: string, program = resolve(dirname(fileURLToPath(import.meta.url)), '../../..'), role: RuntimeRole = 'standalone') {
  mkdirSync(target, { recursive: true })
  const filesForRole = role === 'managed' ? ['model-binding-runtime.js'] : runtimeFiles
  for (const file of filesForRole) cpSync(join(program, 'platform/plugin/lib', file), join(target, file))
  const adapter = join(program, 'runtime/adapters/dsh-container')
  for (const file of sdkFiles) cpSync(join(adapter, file), join(target, file))
  cpSync(join(adapter, 'runtime-compat'), join(target, 'runtime-compat'), { recursive: true })
  const dependencies = join(target, 'dependencies')
  cpSync(join(adapter, 'standalone-deps'), dependencies, { recursive: true, filter: source => !source.includes('/node_modules') })
  if (role === 'managed') projectManagedLock(dependencies)
  const web = join(program, 'runtime/adapters/dsh-web/lib')
  const manifestPath = join(web, 'build.outputs.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const files = manifest.files
  if (manifest.schemaVersion !== 1 || !Array.isArray(files) || !files.length || new Set(files).size !== files.length
    || !files.every((name: unknown) => typeof name === 'string' && /^[A-Za-z0-9_-]+\.mjs$/.test(name))) throw new Error(`Web 构建输出清单无效：${manifestPath}；请重新构建 Runtime Web 适配器`)
  mkdirSync(join(target, 'web'), { recursive: true })
  for (const file of ['build.outputs.json', ...files]) cpSync(join(web, file), join(target, 'web', file))
  writeFileSync(join(target, 'package.json'), JSON.stringify({ private: true, type: 'module',
    ...(role === 'standalone' ? { nativeHarnessHome: standaloneNativeHomeVersion } : {}) }) + '\n')
}

function projectManagedLock(directory: string) {
  const manifestPath = join(directory, 'package.json')
  const lockPath = join(directory, 'package-lock.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const sourceLock = JSON.parse(readFileSync(lockPath, 'utf8'))
  manifest.dependencies = runtimeDependenciesForRole(manifest.dependencies, 'managed')
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const env = { ...process.env, PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter) }
  execFileSync(preparedBuildNpm(env), ['install', '--package-lock-only', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', '--omit=dev'], {
    cwd: directory, env, stdio: ['ignore', 'ignore', 'inherit'],
  })
  const projected = JSON.parse(readFileSync(lockPath, 'utf8'))
  for (const [path, item] of Object.entries(projected.packages)) {
    if (!path) continue
    const original = sourceLock.packages[path]
    if (!original || JSON.stringify(item) !== JSON.stringify(original)) throw new Error(`托管 Runtime 离线锁投影改变了原始依赖：${path}`)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) stageStandalone(resolve(process.argv[2]), undefined, readRuntimeRole(process.argv[3]))
