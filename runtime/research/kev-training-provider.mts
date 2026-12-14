import { runTrainingProviderCli } from '../../packages/host/hep-compute-variants/contracts/training-provider.ts'

export { trainingOperation } from '../../packages/host/hep-compute-variants/contracts/training-provider.ts'

if (import.meta.main) await runTrainingProviderCli(process.argv.slice(2))
