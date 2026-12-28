import { spawnSync } from 'node:child_process'
import { load } from 'js-yaml'
import { harnessSource } from '@harness-engineering-platform/hep-assets/source'
import { VERSION_ID } from './version-id.ts'

type MapValue = Record<string, any>

function assertVersionIdentity(id: string, change: MapValue) {
  const match = VERSION_ID.exec(id)
  if (!match || change?.agent_id !== match[1] || change.experiment_id !== id) throw new Error('change.yaml 与版本身份不一致')
  if (id.startsWith('VAR-') && (!change.compute_variant || typeof change.compute_variant !== 'object' || Array.isArray(change.compute_variant))) throw new Error('VAR 版本必须声明 compute_variant')
}

export function versionSource(root: string, id: string, commit: string): MapValue {
  if (!/^[a-f0-9]{40}$/i.test(commit)) throw new Error('旧版本须指定 40 位固定 Git 提交')
  if (!VERSION_ID.test(id)) throw new Error('旧版本 ID 格式无效')
  const object = spawnSync('git', ['cat-file', '-t', commit], { cwd: root, encoding: 'utf8' })
  if (object.status !== 0 || object.stdout.trim() !== 'commit') throw new Error('指定对象不是可读取的 Git 提交')
  const base = `evolution/experiments/${id}`
  const read = (path: string, optional = false): string | undefined => {
    const result = spawnSync('git', ['show', `${commit}:${path}`], { cwd: root, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 })
    if (result.status === 0) return result.stdout
    if (optional) return undefined
    throw new Error(`固定提交缺少版本文件：${path}`)
  }
  const change = load(read(`${base}/change.yaml`)!) as MapValue
  assertVersionIdentity(id, change)
  const text = read(`${base}/candidate/harness.yaml`, true)
  const harness = text ? load(text) as MapValue : undefined
  let legacy: MapValue | undefined
  if (!harness?.loadable_assets) {
    for (const path of ['config/sources.json', 'packages/runtime/hep-business-runtime/adapter/sources.json']) {
      const old = read(path, true)
      if (old) { legacy = JSON.parse(old).sources?.[id]; break }
    }
  }
  return harnessSource(change.agent_id, `${base}/candidate`, harness, read, text, legacy)
}
