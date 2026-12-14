import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

export type JsonMap = Record<string, any>
export const RUN_ID = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
export const RUN_STATUSES = ['planned', 'running', 'completed', 'failed', 'cancelled'] as const
export const FINAL_STATUSES = ['completed', 'failed', 'cancelled'] as const
export const EXECUTION_STATUSES = ['completed', 'error', 'skipped'] as const
export const VERDICTS = ['passed', 'failed', 'inconclusive'] as const
export const GAP_CLASSIFICATIONS = ['harness', 'input', 'method', 'environment', 'unknown'] as const
export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
export const has = (value: unknown, keys: readonly string[]) => isObject(value) && keys.every(key => Object.hasOwn(value, key))
export const objectKeysAre = (value: unknown, keys: readonly string[]) => has(value, keys) && Object.keys(value as JsonMap).length === keys.length
export const isObject = (value: unknown): value is JsonMap => Boolean(value && typeof value === 'object' && !Array.isArray(value))
export const isOn = <T extends string>(list: readonly T[], value: unknown): value is T => typeof value === 'string' && list.includes(value as T)
export const textValue = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())
export const pathInfo = (path: string) => lstatSync(path, { throwIfNoEntry: false })
export const isFile = (path: string) => pathInfo(path)?.isFile() ?? false

export function validateEvidenceRef(run: string, value: unknown) {
  if (!textValue(value)) throw new Error('evidence_ref must be a non-empty relative path')
  if (isAbsolute(value) || value.split('/').includes('..') || value.includes('\\')) throw new Error('evidence_ref must be a safe relative path')
  const target = join(run, value), stat = pathInfo(target)
  if (!stat || stat.isSymbolicLink()) throw new Error('evidence_ref must point to material evidence inside the Run')
  if (realpathSync(target) === resolve(target)) {
    if (stat.isFile() && stat.size > 0) return
    if (stat.isDirectory() && readdirSync(target, { recursive: true, withFileTypes: true }).some(entry => entry.isFile() && (pathInfo(join(entry.parentPath, entry.name))?.size ?? 0) > 0)) return
  }
  throw new Error('evidence_ref must point to material evidence inside the Run')
}
