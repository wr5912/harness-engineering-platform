import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { resolveWorkspaceLocation } from '@harness-engineering-platform/hep-context/paths'
import { reportJson, saveJson } from '../src/kev-data/dataset-stage.mts'
import { performReport } from './human-report.ts'
import { entries, KEV_COMMIT, nativeJson, object, type JsonRecord } from '../src/kev-data/native-input.mts'
import { inspectTrainingDataset, trainingPartitions } from '../src/kev-data/training-plan-dataset.mts'
import { checkpointContract, contextLimits, executionInitFrom, fileDigest, requireTraining as requireValue, trainingJson, trainingPath,
  trainingText, verifyCheckpointSource, verifyLegacyTrainingIdentity, verifyTrainingVendor } from '../src/kev-data/training-plan-files.mts'
import { defaultRecipe, executionEnvironment, recipeDtype, trainingCards, trainingSettings, verifiedTrainingRecipe } from '../src/kev-data/training-plan-recipe.mts'

export { verifyTrainingVendor }

const refusedKeys = new Set(['password', 'token', 'api_key', 'private_key', 'ssh_password', 'access_token', 'github_pat'])
const encodingChecks = ['metadata', 'native_imports', 'tokenizer', 'native_loader', 'native_materialize', 'strict_encoding', 'native_fits',
  'target_mapping', 'choice_shuffle', 'final_identity_recheck']

function rejectCredentials(value: unknown) {
  if (Array.isArray(value)) value.forEach(rejectCredentials)
  else if (object(value)) for (const [key, item] of entries(value)) {
    requireValue(!refusedKeys.has(key.toLowerCase()), 'literal credentials are not training-plan inputs')
    rejectCredentials(item)
  }
  else if (typeof value === 'string') requireValue(!/github_pat_|-----BEGIN PRIVATE KEY/.test(value), 'literal credentials are not training-plan inputs')
}

function prepareSource(value: unknown, kind: unknown) {
  requireValue(object(value), 'real_source_run_ids_required')
  for (const key of ['agent_id', 'parent_experiment_id']) trainingText(value[key], 'source.' + key)
  requireValue(typeof value.parent_ref === 'string' && /^git:[0-9a-f]{40}$/.test(value.parent_ref), 'fixed_parent_ref_required')
  const runs = value.source_run_ids
  requireValue(Array.isArray(runs) && runs.every(item => typeof item === 'string' && item.trim()) && (runs.length || kind === 'legacy-native'),
    'real_source_run_ids_required')
  return value
}

function prepareEnvironment(value: unknown) {
  requireValue(object(value), 'invalid_training_environment')
  const env = executionEnvironment(Object.hasOwn(value, 'env') ? value.env : {}), kev_root = trainingPath(value.kev_root, 'environment.kev_root')
  const run_root = trainingPath(value.run_root, 'environment.run_root'), credential_ref = value.credential_ref ?? null
  requireValue(!run_root.includes(':'), 'native_calibration_path_cannot_contain_colon')
  requireValue(!statSync(run_root, { throwIfNoEntry: false }), 'run_root_already_exists_choose_new_run')
  requireValue(credential_ref === null || typeof credential_ref === 'string' && /^ref:[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(credential_ref), 'invalid_credential_reference')
  return { environment: { kev_root, run_root, server_id: value.server_id ?? null, credential_ref,
    ...(Object.hasOwn(value, 'env') ? { env } : {}) }, env }
}

export function buildTrainingPlan(request: JsonRecord, requestPath: string, managerHome = process.env.HARNESS_MANAGER_DSH_HOME ?? '') {
  rejectCredentials(request)
  requireValue(request.schema_version === 'kev-training-request/v1', 'unsupported_request_version')
  requireValue(request.intent === 'prepare_training', 'plan_only_or_other_intent_cannot_prepare_executable_training')
  const vendor = verifyTrainingVendor(managerHome), dataRequest = request.dataset ?? {}
  const source = prepareSource(request.source ?? {}, dataRequest.kind)
  const dataset = inspectTrainingDataset(trainingPath(dataRequest.directory, 'dataset.directory'), dataRequest.kind)
  const checkpoint = checkpointContract(request.checkpoint ?? {}), { environment, env } = prepareEnvironment(request.environment ?? {})
  const training = trainingSettings(Object.hasOwn(request, 'training') ? request.training : {}, checkpoint, dataset.files.calibration.groups)
  const dtype = recipeDtype(training.recipe)
  const plan = { schema_version: 'kev-training-plan/v1', status: 'prepared', request_sha256: fileDigest(requestPath), kev_commit: KEV_COMMIT,
    vendor, source, dataset, checkpoint, environment, training, context_limits: contextLimits,
    augmentation: { p_none: 0, p_none_distract: 0, p_distract: 0, p_none_pair: 0, choice_shuffle: true },
    commands: trainingCards(checkpoint, dataset, training, environment.kev_root, environment.run_root, env),
    execution: { tokenization: 'not_run', training: 'not_run', calibration: 'not_run', deployment: 'not_run', equivalence: 'not_evaluated' },
    warnings: [
      'Command cards are not jobs or proof of execution; plan_only requests must not execute, while explicit implement tasks still require a real executor and execution receipts.',
      `The ${training.recipe} recipe requires LoRA and CUDA/${dtype}; hardware support and budget need actual executor checks.`,
      'Calibration report does not persist temperature. See references/calibration.md before any checkpoint change.',
      'Final-test card is reserved for independent acceptance; the external executor must enforce the frozen-checkpoint gate. Raw benchmarks use T=1.',
      'Model input length, label quality, class coverage and full-Harness equivalence are separate checks.',
    ],
  }
  verifiedTrainingRecipe(plan)
  return plan
}

const equalJson = (left: unknown, right: unknown) => nativeJson(left, true) === nativeJson(right, true)

function verifyEncodingReport(report: JsonRecord, plan: JsonRecord, recipe: string) {
  const reportRecipe = Object.hasOwn(report, 'training_recipe') ? report.training_recipe
    : Object.hasOwn(plan.training, 'recipe') ? defaultRecipe : recipe
  requireValue(reportRecipe === recipe, 'encoding_training_recipe_mismatch')
  const source = verifyCheckpointSource(plan.checkpoint)
  if (plan.checkpoint.local_snapshot != null) requireValue(equalJson(report.checkpoint_source, source), 'encoding_checkpoint_source_mismatch')
  requireValue(report.kev_commit === plan.kev_commit, 'encoding_runtime_mismatch')
  requireValue(report.base === plan.checkpoint.base && report.base_revision === plan.checkpoint.base_revision, 'encoding_tokenizer_mismatch')
  requireValue(Array.isArray(report.failures) && !report.failures.length && encodingChecks.every(key => report.checks?.[key] === 'passed'),
    'encoding_native_checks_incomplete')
  requireValue(equalJson(report.tokenstats?.limits, contextLimits), 'encoding_limits_mismatch')
  const total = entries(plan.dataset.files).reduce((sum, [, item]) => sum + item.records, 0)
  requireValue(report.checked_records === total, 'encoding_population_mismatch')
  return source
}

function verifyEncodingInputs(report: JsonRecord, plan: JsonRecord) {
  requireValue(fileDigest(plan.checkpoint.metadata_path) === plan.checkpoint.metadata_sha256, 'checkpoint_metadata_changed_after_encoding')
  requireValue(fileDigest(plan.dataset.manifest.path) === plan.dataset.manifest.sha256, 'split_manifest_changed_after_encoding')
  if (plan.dataset.kind === 'legacy-native') {
    const identity = verifyLegacyTrainingIdentity(plan.dataset)
    requireValue(equalJson(report.legacy_review_identity, identity), 'encoding_legacy_review_identity_mismatch')
  }
  for (const [partition, item] of entries(plan.dataset.files)) {
    requireValue(fileDigest(item.path) === item.sha256, 'dataset_changed_after_encoding: ' + partition)
    const checked = report.files?.[partition]
    requireValue(checked?.sha256 === item.sha256 && checked.records === item.records, 'encoding_file_identity_mismatch: ' + partition)
    requireValue(report.tokenstats?.partitions?.[partition]?.checked_records === item.records, 'encoding_partition_not_fully_checked: ' + partition)
  }
}

function shellWord(value: string) {
  return /^[\w@%+=:,./-]+$/u.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'"
}

export function authorizedTrainingCard(planPath: string, reportPath: string) {
  const plan = trainingJson(planPath), report = trainingJson(reportPath)
  requireValue(plan.schema_version === 'kev-training-plan/v1' && plan.status === 'prepared', 'plan_not_prepared')
  requireValue(report.schema_version === 'kev-encoding-report/v1' && report.status === 'ready', 'encoding_not_ready')
  requireValue(report.plan_sha256 === fileDigest(planPath), 'encoding_report_plan_mismatch')
  const recipe = verifiedTrainingRecipe(plan), source = verifyEncodingReport(report, plan, recipe)
  verifyEncodingInputs(report, plan)
  const command = plan.commands.train
  return { status: 'encoding_ready_execution_not_started', training_recipe: recipe, checkpoint_source: source, command,
    shell_display: 'cd ' + shellWord(command.cwd) + ' && ' + command.argv.map(shellWord).join(' '),
    remaining: [`Verify executor authorization and actual CUDA/${recipeDtype(recipe)}/VRAM/budget`, 'Capture actual job id, logs and checkpoint receipt'] }
}

const usage = ['用法：node training-plan.ts prepare --request FILE --out NEW_DIR [--json]',
  '      node training-plan.ts commands --plan FILE --encoding-report FILE [--json]'].join('\n')
const prepStage = 'prepare-training'

function prepareCommand(request: string, output: string, machine: boolean) {
  const out = resolveWorkspaceLocation(output)
  requireValue(!statSync(out, { throwIfNoEntry: false }), 'output_directory_already_exists')
  mkdirSync(out, { recursive: true })
  let plan: ReturnType<typeof buildTrainingPlan>
  try { plan = buildTrainingPlan(trainingJson(request), request) }
  catch (error) {
    const reason = (error as Error).message, report = { stage: prepStage, status: 'blocked', reason_codes: [reason], next_allowed_stage: null }
    saveJson(join(out, 'stage-status.json'), report)
    process.stdout.write(performReport({ action: 'emit', out, stage: prepStage, status: 'blocked', summary: '训练方案未生成，尚未启动训练。',
      reason_codes: ['invalid_input'], next_step: '按排查明细修正数据或模型信息后，使用新目录重新准备。', artifacts: [['程序状态', 'stage-status.json']],
      json_output: machine, machine_json: reportJson(report), diagnostics: [reason] }).stdout)
    return 2
  }
  return savePlan(out, plan, machine)
}

function savePlan(out: string, plan: ReturnType<typeof buildTrainingPlan>, machine: boolean) {
  const reasons = ['encoding_not_run', 'executor_not_started'], status = 'requires_review'
  saveJson(join(out, 'training-plan.json'), plan)
  saveJson(join(out, 'stage-status.json'), { stage: prepStage, status, reason_codes: reasons, next_allowed_stage: 'encoding-review' })
  const checkpoint_source = { init_from: plan.checkpoint.init_from, execution_init_from: executionInitFrom(plan.checkpoint) }
  const result = { out, status: 'prepared', training_recipe: plan.training.recipe, checkpoint_source, training: 'not_run', next: 'check-encoding.ts' }
  const names = ['训练', '开发', '校准', '最终测试']
  const counts = trainingPartitions.map((key, index) => `${names[index]}集 ${plan.dataset.files[key].records} 条、${plan.dataset.files[key].groups} 个来源组`)
  process.stdout.write(performReport({ action: 'emit', out, stage: prepStage, status,
    summary: ['训练方案已保存，尚未启动训练。', `配方 ${plan.training.recipe}。${counts.join('；')}。`,
      `模型来源：${checkpoint_source.init_from}；执行位置：${checkpoint_source.execution_init_from}。`],
    reason_codes: reasons, next_step: '在同一训练环境使用所选模型的分词器检查这四份文件。',
    artifacts: [['训练方案及逐阶段命令', 'training-plan.json'], ['程序状态', 'stage-status.json']],
    json_output: machine, machine_json: reportJson(result), limitations: ['格式、复核记录和分组检查不证明标签语义、类别覆盖或完整任务效果。'] }).stdout)
  return 0
}

function commandsCommand(plan: string, report: string, machine: boolean) {
  let result: ReturnType<typeof authorizedTrainingCard>
  try { result = authorizedTrainingCard(plan, report) }
  catch (error) {
    const reason = (error as Error).message
    if (machine) console.log(reportJson({ status: 'blocked', training: 'not_run', reason }))
    else process.stdout.write(performReport({ action: 'summary', stage: 'training-commands', status: 'blocked',
      summary: '计划、编码报告或数据身份未通过核对，尚未启动训练。', next_step: '按诊断修正材料，再重新核对同一批数据。', diagnostics: [reason] }).stdout)
    return 2
  }
  if (machine) console.log(reportJson(result, 2))
  else {
    process.stdout.write(performReport({ action: 'summary', stage: 'training-commands', status: 'requires_review',
      summary: `编码结果和文件身份已核对，${result.training_recipe} 训练命令已准备；尚未执行。`,
      next_step: '在实际训练环境核对执行授权、显存、时间和费用，再由执行器运行并保存日志。' }).stdout)
    console.log(`\n模型来源：${result.checkpoint_source.init_from}\n执行位置：${result.checkpoint_source.execution_init_from}`)
    console.log('\n训练命令（执行目录与参数保持原样）：\n' + result.shell_display)
  }
  return 0
}

function argumentsForTraining(args: string[]) {
  const [action, ...flags] = args
  if (['-h', '--help'].includes(action)) return null
  requireValue(action === 'prepare' || action === 'commands', '必填阶段 prepare 或 commands')
  const common = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } as const
  const string = { type: 'string' } as const
  if (action === 'prepare') {
    const { values } = parseArgs({ args: flags, options: { ...common, request: string, out: string } })
    if (values.help) return null
    requireValue(values.request && values.out, '缺少 --request 或 --out')
    return () => prepareCommand(values.request!, values.out!, values.json === true)
  }
  const { values } = parseArgs({ args: flags, options: { ...common, plan: string, 'encoding-report': string } })
  if (values.help) return null
  requireValue(values.plan, '缺少 --plan')
  requireValue(values['encoding-report'], '缺少 --encoding-report')
  return () => commandsCommand(values.plan!, values['encoding-report']!, values.json === true)
}

function main(args: string[]) {
  let options: ReturnType<typeof argumentsForTraining>
  try { options = argumentsForTraining(args) }
  catch (error) { console.error(usage + '\n' + (error as Error).message); return 2 }
  if (!options) { console.log(usage); return 0 }
  try { return options() }
  catch (error) {
    console.error('训练准备未完成：' + (error as Error).message)
    return 1
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
