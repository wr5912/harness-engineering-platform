import { VERDICTS, type Fields as JsonMap } from './scenario-analysis-facts.ts'

const statuses: Record<string, string> = { planned: '计划', running: '运行中', completed: '已完成', failed: '失败', cancelled: '已取消' }
const outcomes: Record<string, string> = { passed: '通过', failed: '失败', inconclusive: '无法判定' }
const execution: Record<string, string> = { completed: '已完成', error: '执行错误', skipped: '已跳过' }
const cell = (value: unknown) => String(value).replaceAll('\\', '\\\\').replaceAll('|', '\\|').replaceAll('\r', '').replaceAll('\n', '<br>')
const code = (value: unknown) => '`' + String(value) + '`'
const link = (ref: string, label = cell(ref)) => `[${label}](${ref})`
const row = (columns: unknown[]) => '| ' + columns.join(' | ') + ' |'

function sceneRows(scenes: JsonMap[]) {
  return scenes.map(scene => {
    const counts = scene.machine_counts ?? scene.counts
    const reviews = scene.case_reviews ?? []
    const reviewed = VERDICTS.map(verdict => reviews.filter((item: JsonMap) => item.reviewed_verdict === verdict).length)
    return row([cell(scene.scene), scene.case_ids.length, scene.selected_case_ids.length, counts.passed, counts.failed,
      counts.inconclusive, counts.not_executed, scene.review_status ?? scene.status, reviewed.join('/')])
  })
}

function appendFindings(lines: string[], scenes: JsonMap[], analysis: JsonMap, separateDiagnosis: boolean) {
  lines.push('', '### 缺口与归因', '')
  const findings: [string, JsonMap][] = scenes.flatMap(scene => (scene.findings ?? []).map((item: JsonMap) => [scene.scene, item]))
  if (separateDiagnosis) {
    const diagnosis = analysis.source_diagnosis ?? {}, ref = diagnosis.analysis_session?.evidence_ref
    lines.push(`源码诊断：${cell(diagnosis.reason ?? '尚未请求。')}${ref ? ' ' + link(ref, '源码阅读记录') : ''}`, '')
    for (const item of diagnosis.findings ?? []) findings.push(['源码诊断', item])
  }
  if (!findings.length) lines.push('未形成结构化缺口与根因假设；这不表示不存在缺口。', '')
  for (const [scene, finding] of findings) {
    const refs = finding.evidence_refs.map((ref: string) => link(ref)).join('、')
    lines.push(`#### ${cell(scene)} · ${cell(finding.category)}`, '',
      `- 观察到的缺口：${cell(finding.observed_gap)}`, `- 根因假设：${cell(finding.root_cause_hypothesis)}`,
      `- 支持 Case：${finding.support_case_ids.join(', ')}；证据：${refs}`,
      `- 反例 Case：${finding.counterexample_case_ids.join(', ') || '无'}`,
      `- 替代解释：${cell(finding.alternative)}`, `- 证伪方法：${cell(finding.falsification)}`, '')
  }
}

function appendSceneAnalysis(lines: string[], analysis: JsonMap, gaps: JsonMap[], separateDiagnosis: boolean) {
  const scenes = analysis.scenes as JsonMap[]
  lines.push('## 场景覆盖与归因', '',
    '| 场景 | 定义 Case | 已选 | 机器通过 | 机器失败 | 机器无法判定 | 未执行 | 复核状态 | 复核通过/失败/无法判定 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |', ...sceneRows(scenes), '')
  for (const scene of scenes) {
    const ref = scene.analysis_session?.evidence_ref
    lines.push(`- ${cell(scene.scene)}：${cell(scene.review_reason ?? '')}${ref ? ' ' + link(ref, '阅读核对记录') : ''}`)
  }
  appendFindings(lines, scenes, analysis, separateDiagnosis)
  lines.push('### 人工记录的研究缺口', '')
  if (gaps.length) {
    lines.push('| 分类 | 标题 | 观察 | 下一步 | 证据 |', '| --- | --- | --- | --- | --- |')
    for (const gap of gaps) lines.push(row([cell(gap.classification), cell(gap.title), cell(gap.observed), cell(gap.next_step), gap.evidence_ref ? link(gap.evidence_ref) : '-']))
    lines.push('')
  } else lines.push('本 Run 未追加人工研究缺口。', '')
}

function appendCaseResults(lines: string[], trials: JsonMap[], inputs: JsonMap, analysis: JsonMap) {
  lines.push('## Case 结果与证据复核', '', cell(analysis.review_reason ?? '历史 Run 未记录统一复核状态。'), '',
    '有逐 Case 复核时，判定说明采用复核理由；否则采用机器观察。原始机器观察保留在 [`results.jsonl`](results.jsonl)。', '',
    '| Case | 输入 | 判定依据 | 执行状态 | 机器结论 | 复核结论 | 是否修正 | 判定说明 | 证据 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  const reviews = new Map<string, JsonMap>((analysis.scenes ?? []).flatMap((scene: JsonMap) => (scene.case_reviews ?? []).map((item: JsonMap) => [item.case_id, item])))
  const cases = new Map<string, JsonMap>((inputs.evaluation_cases ?? []).map((item: JsonMap) => [item.case_id, item]))
  for (const trial of trials) {
    const contract = cases.get(trial.input_id) ?? {}, review = reviews.get(trial.input_id)
    const corrected = review ? (review.machine_verdict === review.reviewed_verdict ? '否' : '是') : '-'
    const refs = [...new Set<string>([trial.evidence_ref, ...(review?.evidence_refs ?? [])])].map(ref => link(ref)).join('、')
    const label = code(cell(trial.input_id))
    lines.push(row([trial.execution_status === 'skipped' ? `~~${label}~~` : label, cell((contract.inputs ?? []).join('<br>')),
      cell(contract.expected_behavior ?? ''), execution[trial.execution_status] ?? trial.execution_status, outcomes[trial.verdict] ?? trial.verdict,
      review ? outcomes[review.reviewed_verdict] : '-', corrected, cell(review ? review.reason : trial.observation), refs]))
  }
  if (!trials.length) lines.push('| - | - | - | - | - | - | - | 本 Run 未记录 Case 结果。 | - |')
}

export function renderRunReport(manifest: JsonMap, summary: JsonMap, trials: JsonMap[], inputs: JsonMap, analysis: JsonMap,
  gaps: JsonMap[], comparison?: string | null) {
  const machine = summary.machine_trial_verdict_counts, effective = summary.effective_verdict, reviewed = summary.reviewed_case_verdict_counts
  const lines = ['# 测试评估报告', '', '> 本文件由 `run-record.mts finalize` 根据本 Run 的结构化记录自动生成，请勿手工编辑。', '',
    `- Run：${code(manifest.run_id)}`, `- 来源：${code(manifest.source_id)}`, `- Agent：${code(manifest.agent_id)}`,
    `- 状态：${statuses[manifest.status] ?? manifest.status}`, `- 有效结论：${outcomes[effective] ?? effective}`,
    `- 机器结论：${outcomes[summary.machine_overall_verdict] ?? summary.machine_overall_verdict}`, `- 证据复核：${code(summary.review_status)}`,
    `- 开始时间：${code(manifest.created_at)}`, `- 完成时间：${code(manifest.finished_at)}`]
  if (inputs.review_contract) {
    const diagnosis = summary.source_diagnosis ?? {}
    lines.push('- 复核方法：业务效果与源码诊断分别评估；有效结论来自业务结果与效果复核。',
      `- 源码诊断：${code(diagnosis.status ?? 'not_requested')}；已完整读取 ${diagnosis.read_parts ?? 0}/${diagnosis.required_parts ?? 0} 个源码证据分包。`,
      '- 源码诊断完成仅表示本次声明范围已审读，不表示所有代码正确或业务通过。')
  }
  if (inputs.executor) lines.push(`- 执行通道：${code(inputs.executor)}`)
  if (inputs.source_ref) lines.push(`- 固定运行来源：${code(inputs.source_ref)}；当前数据仓库与运行来源分别记录。`)
  if (inputs.mcp_fixture) lines.push(`- 接口环境：${code('mock')}；MCP fixture SHA-256：${code(inputs.mcp_fixture.sha256)}。本报告不证明真实业务系统通过。`)
  if (inputs.selection_mode) lines.push(`- Case 选择：${code(inputs.selection_mode)}`)
  const source = summary.source_verification
  if (source) {
    lines.push(`- 封存来源核对：${code(source.status)}`)
    if (source.status !== 'matched') {
      const changed = source.checks.filter((check: JsonMap) => check.status !== 'matched').map((check: JsonMap) => check.component).join(', ')
      lines.push('', `${code(source.reason)}：${changed} 与初始锁定来源不一致或无法读取。原始 Case 结果保留，本 Run 不能用于证明锁定来源通过；请固定来源后重新运行。`)
    }
  }
  const counts = summary.execution_status_counts
  lines.push('', '## 统计', '', '| 口径 | 总数 | 已完成 | 执行错误 | 已跳过 | 通过 | 失败 | 无法判定 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    row(['机器 Trial', summary.trial_count, counts.completed, counts.error, counts.skipped, machine.passed, machine.failed, machine.inconclusive]))
  if (reviewed) lines.push(row(['证据复核 Case', summary.reviewed_case_count, '-', '-', '-', reviewed.passed, reviewed.failed, reviewed.inconclusive]))
  lines.push('', '机器 Trial 与证据复核 Case 是两种口径；有效结论优先采用完整证据复核。未选场景不代表通过。', '')
  if (analysis.scenes?.length) appendSceneAnalysis(lines, analysis, gaps, Boolean(inputs.review_contract))
  appendCaseResults(lines, trials, inputs, analysis)
  if (comparison) lines.push('', comparison)
  lines.push('', '## 结构化记录', '', '机器结果、证据复核与后续分析以 [`summary.json`](summary.json)、[`results.jsonl`](results.jsonl) 和 [`analysis.json`](analysis.json) 为准。人工缺口以 `gaps.jsonl` 为准（如存在）。', '')
  return lines.join('\n')
}
