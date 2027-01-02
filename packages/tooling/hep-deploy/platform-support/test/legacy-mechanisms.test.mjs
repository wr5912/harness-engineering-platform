import assert from 'node:assert/strict'
import test from 'node:test'
import { legacyMechanismsCheck } from '../../../../../scripts/check/legacy-mechanisms.mts'

test('遗留引用棘轮覆盖真实源文件、旧转换入口和凭据配置', () => {
  const files = new Map([
    ['packages/runtime/hep-business-runtime/adapter/managed-instance-up.mts', 'const workspace = join(root, "evolution", "experiments")'],
    ['packages/host/hep-mcp/contracts/configuration-store.ts', 'if (document.schemaVersion !== 1) return parse(document)'],
    ['packages/host/hep-mcp/contracts/configuration-codec.ts', 'if (document.schemaVersion === 1) return parse(document)'],
    ['packages/tooling/hep-deploy/platform-support/plugin/assets/mcp-credential-layout.json', '{ "legacyFile": ".local/credentials/mcp-manager.json" }'],
    ['packages/tooling/hep-deploy/mcp-migrate.mts', 'const legacy = ".local/credentials/mcp-manager.json"'],
    ['packages/tooling/hep-deploy/platform-support/plugin/test/mcp-store.test.mjs', 'const paths = mcpCredentialPaths(root)'],
    ['packages/runtime/hep-business-runtime/adapter/test_business.mjs', 'const paths = mcpCredentialPaths(root)'],
    ['packages/tooling/hep-deploy/platform-support/plugin/src/help.ts', 'const path = join(root, "evolution", "experiments")'],
    ['packages/tooling/hep-deploy/platform-support/plugin/src/unrelated.ts', 'const data = { schemaVersion: 1 }'],
  ])
  const findings = legacyMechanismsCheck.run({
    files: [...files.keys()], read: path => Buffer.from(files.get(path)),
  })
  assert.deepEqual(findings.map(({ path, line, metric }) => [path, line, metric]), [
    ['packages/runtime/hep-business-runtime/adapter/managed-instance-up.mts', 1, 'experiment-path'],
    ['packages/host/hep-mcp/contracts/configuration-store.ts', 1, 'mcp-v1-store'],
    ['packages/host/hep-mcp/contracts/configuration-codec.ts', 1, 'mcp-v1-store'],
    ['packages/tooling/hep-deploy/platform-support/plugin/assets/mcp-credential-layout.json', 1, 'mcp-credential-path'],
    ['packages/tooling/hep-deploy/mcp-migrate.mts', 1, 'mcp-credential-path'],
    ['packages/tooling/hep-deploy/platform-support/plugin/src/help.ts', 1, 'experiment-path'],
  ])
})
