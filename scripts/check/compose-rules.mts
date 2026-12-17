import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { Check, Context, Finding } from './types.mts'

const composeSources = new Set([
  'packages/runtime/hep-business-runtime/adapter/dsh-dev.mts',
  'packages/runtime/hep-business-runtime/adapter/sdk-instance.mts',
  'packages/runtime/hep-business-runtime/adapter/sdk-instance-state.mts',
  'packages/runtime/hep-business-runtime/adapter/instance-compose.mts',
  'packages/runtime/hep-business-runtime/adapter/instance-execution.mts',
  'packages/runtime/hep-business-runtime/adapter/managed-compose.mts',
  'packages/runtime/hep-business-runtime/adapter/managed-instance-compose.mts',
  'packages/runtime/hep-business-runtime/adapter/managed-instance-environment.mts',
  'packages/runtime/hep-business-runtime/adapter/managed-instance-start.mts',
  'packages/runtime/hep-business-runtime/adapter/managed-instance-up-execution.mts',
  'packages/runtime/hep-business-runtime/adapter/managed-launch-assembly.mts',
  'packages/runtime/hep-business-runtime/adapter/standalone-compose.mts',
  'packages/runtime/hep-business-runtime/adapter/standalone-instance.mts',
  'packages/tooling/hep-deploy/agent/runtime/compact.mts',
  'packages/tooling/hep-deploy/agent/runtime/index.mts',
])

const rules = {
  'C-CFG-02': {
    message: '按 Compose 配置结构设置字段，移除模板文本替换',
    pattern: String.raw`
rule:
  any:
    - pattern: '$TEXT.replace($$$ARGS)'
    - pattern: '$TEXT.replaceAll($$$ARGS)'
constraints:
  TEXT:
    regex: '^(text|template|rendered|compose(Text|Yaml|Source)?)$'
`,
  },
  'C-CFG-03': {
    message: '通过公共 Compose 环境函数显式传入 Docker 连接参数和声明的覆盖项',
    pattern: String.raw`
rule:
  any:
    - kind: pair
      regex: '^env:\s*process\.env$'
    - kind: spread_element
      regex: '^\.\.\.process\.env$'
`,
  },
  'C-CFG-04': {
    message: '从实例配置或 secret 读取环境，移除 Docker inspect 环境回收',
    pattern: String.raw`
rule:
  any:
    - kind: string
      regex: '\.Config\.Env'
    - kind: template_string
      regex: '\.Config\.Env'
`,
  },
}

function findings(context: Context, id: keyof typeof rules): Finding[] {
  const entry = rules[id]
  const command = fileURLToPath(new URL('./node_modules/.bin/ast-grep', import.meta.url))
  return context.files.filter(path => composeSources.has(path)).flatMap(path => {
    const source = context.read(path)
    if (!source) return []
    const spec = 'id: ' + id + '\nlanguage: TypeScript\nseverity: error\nmessage: ' + entry.message + '\n' + entry.pattern.trim()
    const result = spawnSync(command, ['scan', '--stdin', '--json=compact', '--inline-rules', spec],
      { input: source, encoding: 'utf8', timeout: 4000 })
    if (result.error || ![0, 1].includes(result.status ?? -1)) return [{ path, message: '无法运行 Compose 源码结构检查' }]
    const matches = JSON.parse(result.stdout.trim() || '[]') as { range: { start: { line: number } } }[]
    return matches.map(match => ({ path, line: match.range.start.line + 1, message: entry.message }))
  })
}

export const composeRules: Check[] = (Object.keys(rules) as (keyof typeof rules)[]).map(id => ({
  id, scope: 'files', mode: 'block', points: ['L', 'B'], run: context => findings(context, id),
}))
