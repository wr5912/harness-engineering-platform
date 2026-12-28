import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { workflowRuns } from '@harness-engineering-platform/hep-mcp/workflow-runs'

const id = 'run-00000000-0000-4000-8000-000000000001'
function fixture(t, record) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-details-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.hep/state/mcp/runs'); mkdirSync(directory, { recursive: true })
  const file = join(directory, id + '.json')
  writeFileSync(file, JSON.stringify({ engine: 'workflow', run_id: id, status: 'completed', artifacts: [], ...record }))
  return { runs: workflowRuns(root), file }
}

test('组合摘要只公布真正可读的明细节点，结构与进度节点仍保留在节点统计', t => {
  const f = fixture(t, { nodes: {
    root: { status: 'completed' }, 'root/baseline': { status: 'completed' },
    'root/baseline/assets[0]': { status: 'completed' },
    'root/baseline/assets[0]/report': { status: 'completed' },
    'root/baseline/assets[0]/readiness': { status: 'completed' },
    'root/reachability/mode/explicit': { status: 'completed' },
  }, version: { versionId: 'v1', definition: { toolName: 'inspection_baseline' } },
  result: { checks: { baseline: { items: [{ assetId: 9106, status: 'ready' }] } } } })
  const before = readFileSync(f.file, 'utf8'), summary = f.runs.summary(id)
  assert.equal(summary.version.toolName, 'inspection_baseline')
  assert.equal(summary.nodes_summary.total, 6)
  assert.deepEqual(summary.detail_nodes.baseline, ['root/baseline', 'root/baseline/assets[0]'])
  assert.deepEqual(summary.detail_nodes.reachability, [])
  for (const key of new Set(Object.values(summary.detail_nodes).flat())) assert.doesNotThrow(() => f.runs.details(id, key))
  assert.throws(() => f.runs.details(id, 'root/baseline/assets[0]/report'), /没有可读取/)
  assert.equal(readFileSync(f.file, 'utf8'), before)
})

test('显式保存的空结果保持可读，查询继承属性不会当作运行节点', t => {
  const f = fixture(t, { nodes: { root: { status: 'completed', result: null }, 'root/status': { status: 'completed', result: {} } } })
  assert.deepEqual(f.runs.summary(id).detail_nodes.root, ['root'])
  assert.equal(f.runs.details(id, 'root').total, 0)
  assert.equal(f.runs.details(id, 'root/status').total, 1)
  assert.throws(() => f.runs.details(id, 'toString'), /节点不存在/)
})
