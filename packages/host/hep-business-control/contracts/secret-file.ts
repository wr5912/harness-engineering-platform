import { randomBytes } from 'node:crypto'
import { chmodSync, chownSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'

export function resolveBusinessSecretFile(assetRoot: string, value: string): string {
  return isAbsolute(value) ? value : resolve(assetRoot, value)
}

export function prepareBusinessRuntimeFile(file: string): void {
  if (process.geteuid?.() === 0) chownSync(file, 1000, 1000)
  chmodSync(file, 0o600)
}

export function ensureBusinessSecret(assetRoot: string, value: string): string {
  const file = resolveBusinessSecretFile(assetRoot, value)
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true })
    try { writeFileSync(file, randomBytes(48), { mode: 0o600, flag: 'wx' }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  if (statSync(file).size < 32) throw new Error('业务接入共享密钥必须至少为 32 字节')
  prepareBusinessRuntimeFile(file)
  return file
}
