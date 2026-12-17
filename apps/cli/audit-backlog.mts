import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../../packages/host/hep-context/contracts/paths.ts'
import { runtimeAuditBacklog } from './runtime-audit-backlog.mts'

try {
  const { values } = parseArgs({ options: {
    root: { type: 'string' }, 'data-root': { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log('hep data audit-backlog [--root 程序根] [--data-root 数据根] [--json]')
  } else {
    const report = await runtimeAuditBacklog(resolve(values.root ?? defaultProgramRoot()),
      resolve(values['data-root'] ?? defaultAssetRoot()))
    console.log(JSON.stringify(report, null, 2))
    if (!['observed_drained', 'no_registered_runtime'].includes(report.status)) process.exitCode = 1
  }
} catch {
  console.log(JSON.stringify({ status: 'unavailable', reason: 'runtime_registration_unavailable' }))
  process.exitCode = 1
}
