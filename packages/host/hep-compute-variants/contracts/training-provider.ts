import { runTrainingProviderCli } from '../src/kev-training-provider.mts'

export { runTrainingProviderCli, trainingOperation } from '../src/kev-training-provider.mts'
export type TrainingProvider = Pick<typeof import('../src/kev-training-provider.mts'), 'trainingOperation'>

if (import.meta.main) await runTrainingProviderCli(process.argv.slice(2))
