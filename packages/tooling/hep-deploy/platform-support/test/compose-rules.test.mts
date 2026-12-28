import assert from 'node:assert/strict'
import test from 'node:test'
import { composeRules } from '../../../../../scripts/check/compose-rules.mts'
import type { Context } from '../../../../../scripts/check/types.mts'

const typescript = 'packages/runtime/hep-business-runtime/adapter/sdk-instance.mts'
const composeEntrypoints = ['instance-execution', 'managed-compose', 'standalone-compose', 'managed-instance-up-execution', 'managed-launch-assembly']
  .map(name => `packages/runtime/hep-business-runtime/adapter/${name}.mts`)
const fixtures: Record<string, string> = {
  'C-CFG-02': 'const changed = compose.replaceAll("a", "b")',
  'C-CFG-03': 'spawn("docker", [], { env: process.env })',
  'C-CFG-04': 'const format = "{{json .Config.Env}}"',
}

for (const rule of composeRules) {
  test(rule.id + ' 拦截 Compose 负例并忽略等价注释', async () => {
    const fixture = fixtures[rule.id]
    const context = {
      files: [typescript, ...composeEntrypoints],
      read: () => Buffer.from(fixture),
    } as Context
    const findings = await rule.run(context)
    assert.deepEqual(findings.map(item => [item.path, item.line]), context.files.map(path => [path, 1]))
    assert.deepEqual(await rule.run({
      ...context, read: () => Buffer.from('// ' + fixture),
    }), [])
  })
}
