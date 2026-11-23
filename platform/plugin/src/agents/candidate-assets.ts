import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_SCHEMA, Type, load } from 'js-yaml'
import { assertAssetPath, BOOTSTRAP_ENV, candidateFiles, dataPath } from '../tasks/files.ts'
import { AssetOperationError } from '../tasks/asset-error.ts'
import { versionSource } from './version-source.ts'

const schema = DEFAULT_SCHEMA.extend([new Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: value => value })])

/** 历史来源桥接只读复核旧 Candidate 的完整结构，不执行其中的代码。 */
export function assertCandidateAssets(root: string, id: string, webBootstrap = true) {
  const prefix = `evolution/experiments/${id}/candidate/`, candidate = dataPath(root, prefix.slice(0, -1))
  const reject = (path: string, reason: string): never => { throw new AssetOperationError('candidate_assets_invalid', 'Candidate 装载资产不完整或不安全', {
    stage: 'candidate-assets', path, reason, next_action: '核对旧 Candidate 的原始来源和固定提交',
  }) }
  let source: ReturnType<typeof versionSource>
  try { source = versionSource(root, id) }
  catch (error) { reject('harness.yaml', error instanceof Error && error.name === 'Error' ? error.message : '请核对版本身份和 loadable_assets 装载声明及 YAML 格式') }
  const requirePath = (path: string, directory = false) => {
    try {
      const info = lstatSync(dataPath(candidate, path))
      if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) reject(path, directory ? '需要实体目录' : '需要普通单链接文件')
    } catch (error) {
      if (error instanceof AssetOperationError) throw error
      reject(path, '文件或目录缺失，或路径包含符号链接')
    }
  }
  for (const path of ['dsh/workspace', 'dsh/presets', 'dsh/managed']) requirePath(path, true)
  for (const path of ['harness.yaml', `dsh/presets/${source!.preset}`, `dsh/managed/${source!.patch}`,
    ...(source!.guard ? [`dsh/managed/${source!.guard}`] : []),
    ...(source!.profile_manifest ? [source!.profile_manifest.slice(prefix.length)] : []),
    ...Object.values(source!.harness_runtime?.preset_files ?? {}), ...Object.values(source!.harness_runtime?.role_instructions ?? {})] as string[]) {
    requirePath(path)
    if (/\.(?:ya?ml|json)$/.test(path)) {
      try {
        const bytes = readFileSync(dataPath(candidate, path))
        if (bytes.includes(0)) throw new Error('binary')
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        if (path.endsWith('.json')) JSON.parse(text)
        else load(text, { schema })
      } catch { reject(path, '引用配置必须是有效的 YAML/JSON 文本；不执行 !!js') }
    }
  }
  if (source!.harness_runtime?.project_workspace) requirePath(source!.harness_runtime.project_workspace.path, true)
  if (source!.profile === 'web' && webBootstrap) requirePath(BOOTSTRAP_ENV)
  for (const path of candidateFiles(candidate)) {
    try { assertAssetPath(path, path === BOOTSTRAP_ENV ? readFileSync(dataPath(candidate, path)) : undefined) }
    catch (error) { reject(path, (error as Error).message) }
  }
  return source!
}
