import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const yaml = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
type Entry = Record<string, unknown>

/** 投影只应用于本次挂载，保留业务来源中可编辑的 Cordis Patch。 */
export function disableUnavailablePlugins(source: string, containerSource: string, target: string, unavailable: string[]) {
  const base = pathToFileURL(containerSource)
  const patch = yaml.load(readFileSync(source, 'utf8'))
  if (!Array.isArray(patch)) throw new Error('业务插件 Patch 必须是 Cordis 条目列表')
  const entries = new Set<object>()
  function visit(value: unknown) {
    if (!value || typeof value !== 'object' || entries.has(value)) return
    entries.add(value)
    if (Array.isArray(value)) { value.forEach(visit); return }
    const entry = value as Entry
    if (typeof entry.name === 'string') {
      const local = /^(?:\/|\.\.?\/|file:)/.test(entry.name) ? fileURLToPath(new URL(entry.name, base)) : undefined
      if (entry.name.startsWith('./') || entry.name.startsWith('../')) entry.name = local
      if (local && unavailable.some(path => local === path || local.startsWith(path + '/'))) entry.disabled = true
    }
    const config = entry.config as Entry | undefined
    if (entry.name === 'cordis:include' && typeof config?.path === 'string' && /^\.\.?\//.test(config.path)) {
      config.path = fileURLToPath(new URL(config.path, base))
    }
    for (const nested of [entry.insert, entry.children, entry.plugins, config?.plugins]) visit(nested)
  }
  visit(patch)
  mkdirSync(dirname(target), { recursive: true })
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, yaml.dump(patch), { flag: 'wx', mode: 0o444 })
    renameSync(temporary, target)
  } finally {
    rmSync(temporary, { force: true })
  }
  return target
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(disableUnavailablePlugins(process.argv[2], process.argv[3], process.argv[4], process.argv.slice(5)))
}
