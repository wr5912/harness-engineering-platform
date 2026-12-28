import { runInspectionCli } from '@harness-engineering-platform/hep-engineering/source-inspection'

if (import.meta.main) process.exitCode = await runInspectionCli(process.argv.slice(2))
