import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { validateExperiment as validateHistoricalExperiment } from '@harness-engineering-platform/hep-evaluation/experiment-validation'
import { validateAnalysis } from './scenario-analysis-source.mts'

export function validateExperiment(experiment: string) {
  return validateHistoricalExperiment(experiment, validateAnalysis)
}

function main(args: string[]) {
  const usage = 'usage: validate-experiment.mts [-h] experiment'
  if (args.includes('-h') || args.includes('--help')) {
    console.log(usage + '\n\n校验一个 Harness Experiment 的最小可复现研究记录。')
    return 0
  }
  if (args.length !== 1 || args[0].startsWith('-') && args[0] !== '-') {
    console.error(usage + '\nvalidate-experiment.mts: 需要 Experiment 路径')
    return 2
  }
  const path = resolve(args[0])
  const experiment = existsSync(path) ? realpathSync(path) : path
  const { payload, code } = validateExperiment(experiment)
  console.log(JSON.stringify(payload, null, 2))
  return code
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
