import { createHash, randomBytes } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { programRoot } from '../workspace.ts'

const EXCLUDED = new Set(['runs', 'history', 'RuntimeHOME', 'sessions', 'cache', '.git', 'node_modules', '__pycache__'])
export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

export function atomicWrite(file: string, body: string | Buffer, desiredMode?: number) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}.tmp`
  const mode = desiredMode ?? (existsSync(file) ? lstatSync(file).mode & 0o777 : undefined)
  try {
    writeFileSync(tmp, body, { flag: 'wx', mode })
    if (mode !== undefined) chmodSync(tmp, mode)
    renameSync(tmp, file)
  } finally { rmSync(tmp, { force: true }) }
}

/** 业务路径必须保持相对身份；拒绝路径任意一层的符号链接。 */
export function dataPath(root: string, path: string): string {
  if (typeof path !== 'string' || !path || path.includes('\\') || path.startsWith('/') || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('路径必须是工作区内的 POSIX 相对路径')
  }
  let cursor = resolve(root)
  for (const part of path.split('/')) {
    cursor = join(cursor, part)
    if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('不允许符号链接路径')
  }
  return cursor
}

/** 与 run_record.candidate_digest 共用路径、执行位和内容摘要口径。 */
export function candidateDigest(candidate: string, rootExcluded: readonly string[] = []): string {
  const hash = createHash('sha256')
  for (const entry of candidateFiles(candidate, [], rootExcluded)) {
    const mode = lstatSync(join(candidate, entry)).mode & 0o111 ? 0o755 : 0o644
    hash.update(JSON.stringify([entry, mode, sha256(readFileSync(join(candidate, entry)))]))
  }
  return hash.digest('hex')
}

/** HTTP 查询逐文件异步读取，摘要顺序、执行位与同步装配合同相同。 */
export async function candidateSnapshotAsync(candidate: string, signal?: AbortSignal, rootExcluded: readonly string[] = []) {
  const hash = createHash('sha256'), files: string[] = []
  async function walk(path: string) {
    for (const name of (await readdir(join(candidate, path))).sort()) {
      signal?.throwIfAborted()
      if (EXCLUDED.has(name) || name.endsWith('.llm-api-key') || (!path && rootExcluded.includes(name))) continue
      const rel = path ? `${path}/${name}` : name, file = join(candidate, rel)
      const stat = await lstat(file)
      if (stat.isSymbolicLink()) throw new Error('Candidate 不能包含符号链接')
      if (stat.isDirectory()) await walk(rel)
      else if (stat.isFile()) {
        files.push(rel)
        hash.update(JSON.stringify([rel, stat.mode & 0o111 ? 0o755 : 0o644, sha256(await readFile(file, { signal }))]))
      }
    }
  }
  await walk('')
  return { files: files.sort(), digest: `sha256:${hash.digest('hex')}` }
}

export function candidateFiles(candidate: string, extraExcluded: readonly string[] = [], rootExcluded: readonly string[] = []): string[] {
  const files: string[] = []
  const excluded = extraExcluded.length ? new Set([...EXCLUDED, ...extraExcluded]) : EXCLUDED
  function walk(path: string) {
    for (const name of readdirSync(join(candidate, path)).sort()) {
      if (excluded.has(name) || name.endsWith('.llm-api-key') || (!path && rootExcluded.includes(name))) continue
      const rel = path ? `${path}/${name}` : name
      const stat = lstatSync(join(candidate, rel))
      if (stat.isSymbolicLink()) throw new Error('Candidate 不能包含符号链接')
      if (stat.isDirectory()) walk(rel)
      else if (stat.isFile()) files.push(rel)
    }
  }
  walk('')
  return files
}

export const BOOTSTRAP_ENV = 'dsh/workspace/.env'
export function assertAssetPath(path: string, content?: string | Buffer): void {
  if (path.split('/').some(name => EXCLUDED.has(name) || (name === '.env' && path !== BOOTSTRAP_ENV) || name.startsWith('.env.') || name.endsWith('.llm-api-key'))) {
    throw new Error('运行状态、依赖、环境凭据和 LLM API Key 不能作为装配资产')
  }
  if (path === BOOTSTRAP_ENV && content !== undefined && !Buffer.from(content).equals(readFileSync(join(programRoot(), 'runtime/adapters/dsh-container/verification-home-controls/locked-bootstrap.env')))) {
    throw new Error('dsh/workspace/.env 必须与 Runtime 注释型占位模板逐字节一致，不能写入环境变量或凭据')
  }
}
