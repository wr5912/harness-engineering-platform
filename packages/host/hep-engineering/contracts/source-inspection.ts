import { runInspectionCli } from '../src/source-inspection/inspect-source.mts'

export { runInspectionCli }

if (import.meta.main) process.exitCode = await runInspectionCli(process.argv.slice(2))
