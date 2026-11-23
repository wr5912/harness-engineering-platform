import assert from 'node:assert/strict'
import test from 'node:test'
import { businessCouplingFindings } from '../check/business-coupling.mts'

test('业务耦合棘轮计入源码路径和业务引用，排除普通注释与测试数据', () => {
  const contents = {
    'platform/mcp/catalog-review/declaration.ts': '// catalog-review\nexport const name = "other-role"\n',
    'platform/plugin/source.ts': 'export const selected = `business:catalog-review-assistant`\n',
    'platform/plugin/source.py': 'selected = "catalog_review"\n# catalog-review\n',
    'platform/test/provider.test.mjs': 'const detected = "catalog-review-assistant"\n',
    'platform/test/fixtures/catalog-review.json': '{"id":"catalog-review-assistant"}\n',
    'platform/plugin/neutral.ts': 'export const selected = "other-catalog-reviewer"\n',
  }
  const findings = businessCouplingFindings({
    files: Object.keys(contents), read: path => Buffer.from(contents[path]),
  }, ['catalog-review-assistant'])
  assert.deepEqual(findings.map(({ path, line, metric }) => [path, line, metric]), [
    ['platform/mcp/catalog-review/declaration.ts', undefined, 'domain-path'],
    ['platform/plugin/source.ts', 1, 'domain-reference'],
    ['platform/plugin/source.py', 1, 'domain-reference'],
    ['platform/test/provider.test.mjs', 1, 'domain-reference'],
  ])
})
