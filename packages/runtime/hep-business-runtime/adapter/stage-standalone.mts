import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { retiredAggregateSpecifiers } from '../../../host/hep-context/contracts/plugin-retirement.ts'

export const standaloneKnowledgeFile = 'standalone-knowledge.js'
export const runtimeFiles = [
  'standalone-bootstrap.js', 'standalone-plugin.js', 'standalone-bridge.js',
  'standalone-connection.js', standaloneKnowledgeFile, 'model-binding-runtime.js',
]

function knowledgeArtifact(program: string) {
  const owner = join(program, 'packages/host/hep-delivery')
  const manifest = join(owner, 'package.json')
  const entry = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8'))?.exports?.['./offline-knowledge'] : undefined
  if (entry === './lib/offline-knowledge.js') return join(owner, entry)
  if (entry !== undefined || retiredAggregateSpecifiers(program).has('@harness-engineering-platform/harness-platform/offline-knowledge')) {
    throw new Error('H08 离线知识制品出口无效或缺失')
  }
  return join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib', standaloneKnowledgeFile)
}

/** 归档提供独立入口所用的适配制品。标准镜像只提供 DSH 和依赖。 */
export function stageStandalone(target: string, program = resolve(import.meta.dirname, '../../../..')) {
  const adapter = join(program, 'packages/runtime/hep-business-runtime/adapter')
  const copy = (source: string, destination: string) => {
    if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) throw new Error('缺少独立运行适配制品：' + source)
    const file = join(target, destination)
    mkdirSync(dirname(file), { recursive: true })
    copyFileSync(source, file)
    chmodSync(file, 0o644)
  }
  for (const name of runtimeFiles) {
    copy(name === standaloneKnowledgeFile ? knowledgeArtifact(program) : join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib', name), name)
  }
  for (const name of ['runtime-environment.mts', 'sdk-preset.mts', 'sdk-profile.patch.yml',
    'runtime-compat/index.ts', 'runtime-compat/package.json']) copy(join(adapter, name), name)

  const web = join(program, 'apps/web/dsh-adapter/lib')
  const manifest = JSON.parse(readFileSync(join(web, 'build.outputs.json'), 'utf8'))
  const files = manifest.files
  if (manifest.schemaVersion !== 1 || !Array.isArray(files) || new Set(files).size !== files.length
    || !['container-webserver.mjs', 'container-web-app.mjs'].every(name => files.includes(name))
    || !files.every((name: unknown) => typeof name === 'string' && /^[A-Za-z0-9_-]+\.mjs$/.test(name))) {
    throw new Error('独立包的 Web 构建输出清单无效或缺少容器入口')
  }
  for (const name of ['build.outputs.json', ...files]) copy(join(web, name), join('web', name))
  const manifestPath = join(target, 'package.json')
  writeFileSync(manifestPath, JSON.stringify({ private: true, type: 'module' }) + '\n', { mode: 0o644 })
  chmodSync(manifestPath, 0o644)
}
