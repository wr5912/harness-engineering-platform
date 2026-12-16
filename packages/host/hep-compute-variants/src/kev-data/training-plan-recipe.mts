import { join } from 'node:path'
import { entries, nativeJson, object, projectJsonRecord, type JsonRecord } from './native-input.mts'
import { executionInitFrom, integerField, requireTraining as requireValue, trainingPath } from './training-plan-files.mts'

export const defaultRecipe = 'cuda-bf16-lora'
const recipeDtypes: Record<string, string> = { [defaultRecipe]: 'bf16', 'cuda-fp32-lora': 'fp32' }
const predictorUnset = ['KEV_MERGE', 'KEV_ATTN', 'KEV_CUDA_GRAPHS', 'KEV_FUSED']
const executionPaths = ['HF_HUB_CACHE', 'UV_PROJECT_ENVIRONMENT']
const executionSwitches: Record<string, string[]> = { HF_HUB_OFFLINE: ['0', '1'], TRANSFORMERS_OFFLINE: ['0', '1'],
  UV_NO_SYNC: ['0', '1'], USE_HUB_KERNELS: ['NO', 'YES'] }
const settingsDefaults = { recipe: defaultRecipe, epochs: 1, lr: 2e-5, batch: 1, accum: 8, seed: 0,
  calibration_folds: 5, calibration_policy: 'report_only' }
type Environment = Record<string, string>
type Card = { cwd: string; argv: string[]; env: Environment; unset_env: string[]; requires: string[] }

export function recipeDtype(recipe: unknown) {
  requireValue(typeof recipe === 'string' && Object.hasOwn(recipeDtypes, recipe), 'unsupported_training_recipe')
  return recipeDtypes[recipe]
}

function recipeFrom(settings: JsonRecord) {
  const dtype = settings.dtype
  if (Object.hasOwn(settings, 'dtype')) requireValue(['bf16', 'fp32'].includes(dtype), 'invalid_training_dtype')
  const recipe = Object.hasOwn(settings, 'recipe') ? settings.recipe : dtype ? `cuda-${dtype}-lora` : defaultRecipe
  requireValue(dtype == null || recipeDtype(recipe) === dtype, 'training_recipe_dtype_mismatch')
  return recipe as string
}

export function executionEnvironment(value: unknown): Environment {
  requireValue(object(value), 'environment.env must be a string map')
  return Object.fromEntries(entries(value).map(([key, item]) => {
    const path = executionPaths.includes(key)
    requireValue(path || Object.hasOwn(executionSwitches, key), 'unsupported_execution_environment_key')
    requireValue(typeof item === 'string', 'environment.env values must be strings')
    if (path) return [key, trainingPath(item, 'environment.env.' + key)]
    requireValue(executionSwitches[key].includes(item), 'invalid_execution_environment_switch: ' + key)
    return [key, item]
  }))
}

export function trainingSettings(supplied: unknown, checkpoint: JsonRecord, calibrationGroups: number) {
  requireValue(object(supplied) && Object.keys(supplied).every(key => Object.hasOwn(settingsDefaults, key) || key === 'dtype'), 'unsupported_training_option')
  const settings = projectJsonRecord(supplied, [...entries(settingsDefaults), ...entries(supplied), ['recipe', recipeFrom(supplied)]])
  const dtype = recipeDtype(settings.recipe)
  requireValue(dtype !== 'fp32' || checkpoint.weights_dtype === 'fp32', 'fp32_recipe_requires_fp32_checkpoint_weights')
  for (const key of ['epochs', 'batch', 'accum', 'calibration_folds']) requireValue(integerField(settings, key) && settings[key] > 0, 'invalid_training_' + key)
  requireValue(settings.calibration_folds >= 2 && settings.calibration_folds <= calibrationGroups, 'calibration_folds_exceed_independent_groups')
  requireValue(integerField(settings, 'seed') && settings.seed >= 0, 'invalid_seed')
  requireValue(typeof settings.lr === 'number' && Number.isFinite(settings.lr) && settings.lr > 0 && settings.lr < 1, 'invalid_learning_rate')
  requireValue(['report_only', 'workload_heldout'].includes(settings.calibration_policy), 'invalid_calibration_policy')
  return settings
}

function prefix(environment: Environment) {
  const venv = environment.UV_PROJECT_ENVIRONMENT
  return [venv ? join(venv, 'bin', 'uv') : 'uv', 'run', 'python']
}

export function trainingArgv(checkpoint: JsonRecord, dataset: JsonRecord, settings: JsonRecord, run: string, environment: Environment = {}) {
  const dtype = recipeDtype(recipeFrom(settings)), init = executionInitFrom(checkpoint)
  const bindings = ['init_from', 'base', 'base_revision', 'lora', 'head_dim', 'lora_targets', 'option_isolation', 'special_embeddings', 'weights_dtype']
  const argv = [...prefix(environment), '-m', 'kev.train', '--data', dataset.files.train.path]
  for (const key of bindings) argv.push('--' + key, key === 'init_from' ? init : String(checkpoint[key]))
  for (const key of ['epochs', 'lr', 'batch', 'accum', 'seed']) {
    const number = settings[key], value = key === 'lr' ? nativeJson(number, false, settings, key).replace(/e-(\d)$/i, 'e-0$1') : String(number)
    argv.push('--' + key, number < 1e-4 && key === 'lr' ? number.toExponential().replace(/e-(\d)$/i, 'e-0$1') : value)
  }
  return [...argv, '--checkpointing', '1', '--dtype', dtype, '--device', 'cuda', '--max_state', '384',
    '--p_none', '0', '--p_none_distract', '0', '--p_distract', '0', '--p_none_pair', '0', '--out', join(run, 'checkpoint')]
}

export function verifiedTrainingRecipe(plan: JsonRecord) {
  const settings = plan.training, checkpoint = plan.checkpoint
  requireValue(object(settings), 'invalid_training_recipe')
  const recipe = recipeFrom(settings), dtype = recipeDtype(recipe), train = plan.commands?.train
  requireValue(dtype !== 'fp32' || object(checkpoint) && checkpoint.weights_dtype === 'fp32', 'fp32_recipe_requires_fp32_checkpoint_weights')
  requireValue(object(plan.commands) && object(train), 'training_recipe_command_mismatch')
  let expected: string[]
  try {
    const environment = executionEnvironment(plan.environment.env ?? {})
    expected = trainingArgv(checkpoint, plan.dataset, settings, plan.environment.run_root, environment)
  } catch (error) {
    if (error instanceof TypeError) throw new Error('training_recipe_command_mismatch')
    throw error
  }
  requireValue(Array.isArray(train.argv) && nativeJson(train.argv) === nativeJson(expected), 'training_recipe_command_mismatch')
  requireValue(Array.isArray(train.requires) && train.requires.includes(`CUDA/${dtype}/VRAM-checked`), 'training_recipe_requirement_mismatch')
  return recipe
}

export function trainingCard(cwd: string, argv: string[], requires: string[], environment: Environment,
  env: Environment = {}, unset_env: string[] = []): Card {
  return { cwd, argv, env: { ...environment, ...env }, unset_env, requires }
}

export function trainingCards(checkpoint: JsonRecord, dataset: JsonRecord, settings: JsonRecord, kevRoot: string, run: string, environment: Environment) {
  const cards: Record<string, Card> = {}, base = prefix(environment)
  const card = (argv: string[], requires: string[], env: Environment = {}, unset_env: string[] = []) =>
    trainingCard(kevRoot, argv, requires, environment, env, unset_env)
  const dtype = recipeDtype(settings.recipe), checkpointDir = join(run, 'checkpoint'), calibrationRows = join(run, 'calibration-raw', 'rows.json')
  cards.train = card(trainingArgv(checkpoint, dataset, settings, run, environment), ['encoding-ready', 'actual-executor-authorized', `CUDA/${dtype}/VRAM-checked`])
  const runtime = { KEV_DTYPE: 'fp32', KEV_LORA_SCALE: '1', KEV_BACKEND: 'torch' }
  const benchmark = (partition: string, stage: string) => [...base, '-m', 'kev.benchmark', '--run', checkpointDir,
    '--data', dataset.files[partition].path, '--device', 'cuda', '--out', join(run, stage)]
  for (const partition of ['calibration', 'development']) {
    const name = partition + '-raw'
    cards[name] = card(benchmark(partition, name), ['checkpoint-complete', 'zero-unexpected-rejected-records'],
      { KEV_TEMPERATURE: '1.0', ...runtime }, predictorUnset)
  }
  const evaluation = ['--folds', String(settings.calibration_folds), '--seed', String(settings.seed)]
  cards['calibration-report'] = card([...base, '-m', 'kev.calibrate', '--rows', calibrationRows,
    '--out', join(run, 'calibration-report.json'), ...evaluation], ['calibration-raw-complete', 'report-only-does-not-write-checkpoint-temperature'])
  if (settings.calibration_policy === 'workload_heldout') {
    cards['calibration-write'] = card([...base, 'scripts/calibrate_checkpoint.py', '--run', checkpointDir, '--rows', calibrationRows,
      ...evaluation, '--allow-in-distribution'], ['reviewed-workload-calibration-policy', 'calibration-only-raw-rows', 'all-split-hashes-still-match', 'record-native-in_distribution-reasons'])
    cards['development-calibrated'] = card(benchmark('development', 'development-calibrated'), ['calibration-write-complete'], runtime, ['KEV_TEMPERATURE', ...predictorUnset])
  }
  cards['final-test'] = card(benchmark('test', 'final-test'), ['independent-final-acceptance-authorized', 'checkpoint-temperature-threshold-builders-frozen'],
    runtime, ['KEV_TEMPERATURE', ...predictorUnset])
  return cards
}
