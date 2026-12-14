import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { planAuditImport } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { domainMigration } from '@harness-engineering-platform/hep-persistence-postgres/domain-migration'

test('H14 冷迁移与公开审计共用预览函数，重复或无效事件维持来源摘要和原字节', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-audit-owner-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = join(root, '.hep/state/business-control/state.json')
  const event = { id: 'document-1', at: '2026-12-01T08:00:00Z', action: 'document-open', outcome: 'succeeded' }
  const original = JSON.stringify({ events: [event, event, { id: 'invalid' }] }) + '\n'
  mkdirSync(dirname(state), { recursive: true })
  writeFileSync(join(root, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-audit-owner"}\n')
  writeFileSync(state, original)

  const program = fileURLToPath(new URL('../../../../', import.meta.url))
  const { planAuditImport: fromDomain } = await domainMigration(program).audit()
  assert.strictEqual(fromDomain, planAuditImport)
  assert.deepEqual(fromDomain(root), { workspace_id: 'workspace-audit-owner', source_digest: createHash('sha256').update(original).digest('hex'),
    issues: [1, 2], count: 1 })
  assert.equal(readFileSync(state, 'utf8'), original)
})
