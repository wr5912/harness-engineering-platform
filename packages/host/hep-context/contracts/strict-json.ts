import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'

export function parseStrictJson(source: string, label: string): Record<string, any> {
  const parsed = JSON.parse(source)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`contract must be an object: ${label}`)
  const containers: Array<Set<string> | null> = []
  let previous = ''
  for (const [token] of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]/gs)) {
    if (token === '{') containers.push(new Set())
    else if (token === '[') containers.push(null)
    else if (token === '}' || token === ']') containers.pop()
    else if (token === ':') {
      const keys = containers.at(-1)!
      const key: string = JSON.parse(previous)
      if (keys.has(key)) throw new Error(`duplicate key in ${label}: ${key}`)
      keys.add(key)
    }
    previous = token
  }
  return parsed
}

export function readStrictJson(path: string, maxBytes = 1024 * 1024) {
  const label = basename(path)
  if (statSync(path).size > maxBytes) throw new Error(`oversized contract: ${label}`)
  const bytes = readFileSync(path)
  if (bytes.byteLength > maxBytes) throw new Error(`oversized contract: ${label}`)
  return parseStrictJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), label)
}
