import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { nativeBusinessRuntimeEntry } from '../../runtime/hep-business-runtime/contracts/boot.ts'

const filename = 'business-runtime-dependencies.json'
const runtime = '../' + nativeBusinessRuntimeEntry
const manager = 'mcp-manager.js'
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function readRuntimeFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile() || realpathSync(path) !== path) throw new Error(`业务 Runtime 制品或投影不是普通文件：${path}`)
  return readFileSync(path)
}

export function businessRuntimeSha(path: string) {
  const bytes = readRuntimeFile(path)
  return bytes && sha(bytes)
}

export function runtimeProjectionMatches(state: Record<string, string | null>) {
  return Object.entries(state).every(([path, digest]) => businessRuntimeSha(path) === digest)
}

type Projection = { schemaVersion: 1; artifacts: Array<{ artifact: string; sha256: string; imports: string[] }> }

function parseProjection(bytes: Buffer, label: string): Projection {
  let value: Projection | undefined
  try { value = JSON.parse(bytes.toString('utf8')) } catch { /* 统一报告格式问题。 */ }
  const artifacts = value?.artifacts
  if (value?.schemaVersion !== 1 || !Array.isArray(artifacts) || artifacts.length !== 2
    || ![manager, runtime].every(name => artifacts.some(entry => entry?.artifact === name))
    || artifacts.some(entry => typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)
      || !Array.isArray(entry.imports) || entry.imports.some(name => typeof name !== 'string' || !name.length))) {
    throw new Error(`${label}业务 Runtime 依赖投影格式无效，请重新构建`)
  }
  return value
}

function readProjection(file: string, label: string) {
  const bytes = readRuntimeFile(file)
  if (!bytes) throw new Error(`${label}缺少业务 Runtime 构建依赖投影：${file}`)
  return { bytes, digest: sha(bytes), data: parseProjection(bytes, label) }
}

export function businessRuntimeArtifacts(programRoot: string) {
  const directory = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib')
  const projection = readProjection(join(directory, filename), '宿主')
  for (const entry of projection.data.artifacts) {
    if (businessRuntimeSha(join(directory, entry.artifact)) !== entry.sha256) {
      throw new Error(`宿主业务 Runtime 依赖投影与产物不一致：${entry.artifact}，请重新构建`)
    }
  }
  return projection.data.artifacts
}

export function planBusinessRuntimeProjection(programRoot: string, target: string, candidate: string, baseSha: string, candidateSha: string) {
  const path = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib', filename)
  const managerPath = join(dirname(path), manager)
  const live = readProjection(path, '宿主')
  const before: Record<string, string | null> = { [target]: baseSha, [path]: live.digest, [managerPath]: businessRuntimeSha(managerPath) }
  if (live.data.artifacts.some(row => row.sha256 !== before[join(dirname(path), row.artifact)])) {
    throw new Error('宿主业务 Runtime 依赖投影与现有制品不一致，未应用')
  }
  const evidencePath = join(dirname(candidate), filename)
  const evidence = readProjection(evidencePath, '候选')
  const next = { ...live.data, artifacts: live.data.artifacts.map(row => row.artifact === runtime ? { ...row, sha256: candidateSha } : row) }
  const selected = new Map(next.artifacts.map(row => [row.artifact, row]))
  if (!isDeepStrictEqual(evidence.data, { ...next, artifacts: evidence.data.artifacts.map(row => selected.get(row.artifact)) })) {
    throw new Error('候选业务 Runtime 的制品摘要、依赖或共享 MCP 投影已变化，未应用')
  }
  const bytes = baseSha === candidateSha ? live.bytes : Buffer.from(JSON.stringify(next, null, 2) + '\n')
  const after = { ...before, [target]: candidateSha, [path]: sha(bytes) }
  return { before, after, path, bytes, evidencePath, evidenceSha: evidence.digest }
}
