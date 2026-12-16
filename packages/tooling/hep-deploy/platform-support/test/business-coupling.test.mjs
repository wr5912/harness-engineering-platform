import assert from 'node:assert/strict'
import test from 'node:test'
import { businessCouplingFindings } from '../../../../../scripts/check/business-coupling.mts'

test('业务耦合棘轮计入源码路径和业务引用，排除普通注释与测试数据', () => {
  const contents = {
    'packages/tooling/hep-deploy/platform-support/mcp/catalog-review/declaration.ts': '// catalog-review\nexport const name = "other-role"\n',
    'packages/tooling/hep-deploy/platform-support/plugin/source.ts': 'export const selected = `business:catalog-review-assistant`\n',
    'packages/tooling/hep-deploy/platform-support/plugin/source.py': 'selected = "catalog_review"\n# catalog-review\n',
    'packages/tooling/hep-deploy/platform-support/test/provider.test.mjs': 'const detected = "catalog-review-assistant"\n',
    'packages/tooling/hep-deploy/platform-support/test/fixtures/catalog-review.json': '{"id":"catalog-review-assistant"}\n',
    'packages/tooling/hep-deploy/platform-support/plugin/neutral.ts': 'export const selected = "other-catalog-reviewer"\n',
  }
  const findings = businessCouplingFindings({
    files: Object.keys(contents), read: path => Buffer.from(contents[path]),
  }, ['catalog-review-assistant'])
  assert.deepEqual(findings.map(({ path, line, metric }) => [path, line, metric]), [
    ['packages/tooling/hep-deploy/platform-support/mcp/catalog-review/declaration.ts', undefined, 'domain-path'],
    ['packages/tooling/hep-deploy/platform-support/plugin/source.ts', 1, 'domain-reference'],
    ['packages/tooling/hep-deploy/platform-support/plugin/source.py', 1, 'domain-reference'],
  ])
})
