import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

/** 只解析配置数据；原生 !!js 表达式作为文本保留。 */
export function checkManagerSkillProfile(home: string): void {
  const parser = createRequire(new URL('../plugin/package.json', import.meta.url))('js-yaml')
  const schema = parser.DEFAULT_SCHEMA.extend(new parser.Type('tag:yaml.org,2002:js', {
    kind: 'scalar', construct: (value: string) => ({ expression: value }),
  }))
  const profile = join(home, 'profiles/harness-platform')
  for (const path of [join(home, 'cordis.patch.yml'), join(profile, 'cordis.yml'), join(profile, 'cordis.patch.yml'), join(profile, 'harness-platform.patch.yml')]) {
    if (!existsSync(path)) continue
    const entries = parser.load(readFileSync(path, 'utf8'), { schema })
    if (entries == null) continue
    if (!Array.isArray(entries)) throw new Error(`管理配置须为原生条目列表：${path}`)
    const seen = new Set<object>()
    function visit(list: unknown) {
      if (!Array.isArray(list) || seen.has(list)) return
      seen.add(list)
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue
        const config = entry.config
        if (entry.id === 'skill-filesystem' || entry.name === '@deepseek-ai/dsh-skill-filesystem') {
          if (!usesNativeRoots(config)) throw new Error(`管理 Skill 发现根被覆盖，请核对该 Profile 并重新准备平台：${path}`)
        }
        visit(entry.insert)
        if (Array.isArray(config)) visit(config)
        else visit(config?.plugins)
      }
    }
    visit(entries)
  }
}

function usesNativeRoots(config: unknown): boolean {
  if (config === undefined || config === null) return true
  if (typeof config !== 'object' || Array.isArray(config) || 'expression' in config) return false
  if ('includeDefaultRoots' in config && config.includeDefaultRoots !== true) return false
  return !('customSkillDirs' in config) || (Array.isArray(config.customSkillDirs) && config.customSkillDirs.length === 0)
}
