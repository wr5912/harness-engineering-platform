import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readCompositions } from '../../../plugin/src/mcp/compositions.ts'
import { loadLfxBundle } from '../../../plugin/src/mcp/lfx-assets.ts'

const root = process.env.HARNESS_ASSET_ROOT
const { catalog } = readCompositions(join(root, 'mcp/compositions.json'))
for (const [id, call] of [['inspection-routine', 'routine'], ['inspection-deep', 'deep']]) {
  test(`${id} 固定bundle的summary传入真实执行完成`, () => {
    const entry = catalog.compositions.find(item => item.id === id)
    const bundle = loadLfxBundle(root, id, entry.published, catalog)
    assert.match(bundle.typescript, new RegExp(`summary\\("${call}", \\[\\], context, "completed"\\)`))
    assert.doesNotMatch(bundle.typescript, /execution_status: "unverified"/)
  })
}
