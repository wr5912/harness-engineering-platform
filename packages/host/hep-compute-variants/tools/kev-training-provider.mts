import { runTrainingProviderCli } from '../contracts/training-provider.ts'

export { trainingOperation } from '../contracts/training-provider.ts'

if (import.meta.main) await runTrainingProviderCli(process.argv.slice(2))
