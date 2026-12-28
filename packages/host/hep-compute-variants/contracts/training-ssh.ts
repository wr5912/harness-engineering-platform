import { runTrainingSshCli } from '../src/training-ssh.mts'

if (import.meta.main) await runTrainingSshCli(process.argv.slice(2))
