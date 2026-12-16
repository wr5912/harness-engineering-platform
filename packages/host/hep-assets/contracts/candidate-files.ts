import { createHash } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { sha256 } from './asset-files.ts'
import { programRoot } from '../../hep-context/contracts/workspace.ts'

const EXCLUDED = new Set(['runs', 'history', 'RuntimeHOME', 'sessions', 'cache', '.git', 'node_modules', '__pycache__'])

export function candidateDigest(candidate: string, rootExcluded: readonly string[] = []): string {
  const hash = createHash('sha256')
  for (const entry of candidateFiles(candidate, [], rootExcluded)) {
    const mode = lstatSync(join(candidate, entry)).mode & 0o111 ? 0o755 : 0o644
    hash.update(JSON.stringify([entry, mode, sha256(readFileSync(join(candidate, entry)))]))
  }
  return hash.digest('hex')
}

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
  if (path === BOOTSTRAP_ENV && content !== undefined && !Buffer.from(content).equals(readFileSync(join(programRoot(), 'packages/runtime/hep-business-runtime/adapter/verification-home-controls/locked-bootstrap.env')))) {
    throw new Error('dsh/workspace/.env 必须与 Runtime 注释型占位模板逐字节一致，不能写入环境变量或凭据')
  }
}

export function containsLiteralLlmKey(path: string, content: string): boolean {
  if (path.endsWith('.llm-api-key')) return true
  const key = '(?:DEEPSEEK_API_KEY|OPENAI_API_KEY|LOCAL_LLM_API_KEY|LLM_API_KEY)'
  const scalar = '(?:sk-[A-Za-z0-9_-]+|[A-Za-z0-9_-]{12,})'
  if (new RegExp(`\\b${key}["']?\\s*[:=]\\s*["']${scalar}["']`, 'i').test(content)) return true
  if (new RegExp(`^\\s*(?:export\\s+)?${key}\\s*[:=]\\s*${scalar}(?=\\s|[;,#]|$)`, 'im').test(content)) return true
  if (/(?:\.sh|\.ya?ml|\.env)$/.test(path) || path.split('/').at(-1) === '.env') {
    return new RegExp(`\\b${key}["']?\\s*[:=]\\s*${scalar}(?=\\s|[;,#]|$)`, 'im').test(content)
  }
  return false
}
