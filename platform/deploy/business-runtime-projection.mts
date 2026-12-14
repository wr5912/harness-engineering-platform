import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const projectionName = 'business-runtime-dependencies.json'
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

function regularFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || realpathSync(path) !== path) throw new Error(`业务 Runtime 制品或依赖投影不是常规文件：${path}`)
  return readFileSync(path)
}

export function businessRuntimeSha(path: string) {
  const bytes = regularFile(path)
  return bytes ? hash(bytes) : null
}

type Projection = { schemaVersion: 1; artifacts: Array<{ artifact: string; sha256: string; imports: string[] }> }
function parseProjection(bytes: Uint8Array, label: string): Projection {
  let value: Projection | null = null
  try { value = JSON.parse(Buffer.from(bytes).toString('utf8')) } catch { /* 统一报告损坏的投影。 */ }
  if (value?.schemaVersion !== 1 || !Array.isArray(value.artifacts) || !value.artifacts.length
    || value.artifacts.some(entry => typeof entry?.artifact !== 'string' || !/^[a-z][a-z0-9-]*\.js$/.test(entry.artifact)
      || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)
      || !Array.isArray(entry.imports) || entry.imports.some(name => typeof name !== 'string' || !name.length))
    || new Set(value.artifacts.map(entry => entry.artifact)).size !== value.artifacts.length) {
    throw new Error(`${label}业务 Runtime 依赖投影格式无效，未应用`)
  }
  return value
}

export function planBusinessRuntimeProjection(target: string, candidate: string, baseSha256: string, candidateSha256: string) {
  const path = join(dirname(target), projectionName), bytes = regularFile(path)
  const before: Record<string, string | null> = { [target]: baseSha256, [path]: bytes ? hash(bytes) : null }
  const after = { ...before, [target]: candidateSha256 }
  if (!bytes) return { before, after }
  const live = parseProjection(bytes, '宿主')
  if (!live.artifacts.some(entry => entry.artifact === basename(target))) throw new Error('宿主业务 Runtime 依赖投影缺少主制品，未应用')
  for (const entry of live.artifacts) {
    const related = join(dirname(target), entry.artifact)
    if ((related === target ? baseSha256 : businessRuntimeSha(related)) !== entry.sha256) {
      throw new Error(`宿主业务 Runtime 依赖投影与产物不一致：${entry.artifact}，未应用`)
    }
    if (related !== target) before[related] = after[related] = entry.sha256
  }
  const evidencePath = join(dirname(realpathSync(candidate)), projectionName), evidenceBytes = regularFile(evidencePath)
  if (!evidenceBytes) throw new Error('候选业务 Runtime 同目录缺少构建依赖投影，未应用')
  const evidence = parseProjection(evidenceBytes, '候选')
  const next = { ...live, artifacts: live.artifacts.map(entry => entry.artifact === basename(target) ? { ...entry, sha256: candidateSha256 } : entry) }
  const byName = new Map(next.artifacts.map(entry => [entry.artifact, entry]))
  if (!isDeepStrictEqual(evidence, { ...next, artifacts: evidence.artifacts.map(entry => byName.get(entry.artifact)) })
    || evidence.artifacts.length !== next.artifacts.length) {
    throw new Error('候选业务 Runtime 依赖投影与预期摘要、imports 或其他条目不符，未应用')
  }
  const text = candidateSha256 === baseSha256 ? bytes : Buffer.from(JSON.stringify(next, null, 2) + '\n')
  after[path] = hash(text)
  return { before, after, projection: { path, bytes: text, evidencePath, evidenceSha256: hash(evidenceBytes) } }
}
