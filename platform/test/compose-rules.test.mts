import assert from 'node:assert/strict'
import test from 'node:test'
import { composeRules } from '../check/compose-rules.mts'
import type { Context } from '../check/types.mts'

const python = 'runtime/adapters/dsh-container/dsh-dev'
const typescript = 'runtime/adapters/dsh-container/sdk-instance.mts'
const composeEntrypoints = ['instance-execution', 'managed-compose', 'standalone-compose']
  .map(name => `runtime/adapters/dsh-container/${name}.mts`)
const fixtures: Record<string, [string, string]> = {
  'C-CFG-02': ['compose.replace("a", "b")', 'const changed = compose.replaceAll("a", "b")'],
  'C-CFG-03': ['env = {**os.environ}', 'spawn("docker", [], { env: process.env })'],
  'C-CFG-04': ['format = "{{json .Config.Env}}"', 'const format = "{{json .Config.Env}}"'],
}

for (const rule of composeRules) {
  test(rule.id + ' 拦截 Compose 负例并忽略等价注释', async () => {
    const fixture = fixtures[rule.id]
    const context = {
      files: [python, typescript, ...composeEntrypoints],
      read: (path: string) => Buffer.from(path === python ? fixture[0] : fixture[1]),
    } as Context
    const findings = await rule.run(context)
    assert.deepEqual(findings.map(item => [item.path, item.line]), context.files.map(path => [path, 1]))
    assert.deepEqual(await rule.run({
      ...context, read: path => Buffer.from(path === python ? '# ' + fixture[0] : '// ' + fixture[1]),
    }), [])
  })
}
