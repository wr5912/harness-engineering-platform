import '../../support/composition-fixtures.mjs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.env.HARNESS_ASSET_ROOT
for (const id of ['troubleshooting-business-access', 'troubleshooting-device-offline']) {
  await import(pathToFileURL(join(root, 'mcp/compositions', id, 'tests/python-workflow.test.mjs')))
}
