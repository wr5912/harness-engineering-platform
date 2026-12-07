import { isDeepStrictEqual } from 'node:util'
type Trial = { execution_status: string; verdict: string; observation: string };
type ActualRoute = { provider?: string | null; model?: string | null; reasoningEffort?: string | null };
export type Case = {
  case_id: string; frozen: unknown; trials: Trial[]; output: unknown;
  actual_routes: Array<ActualRoute | null> | null;
  registered_tools?: Array<string[] | null> | null;
  tool_calls?: Array<{ name: string | null; status: string; error_code?: string | null }>;
  review: { reviewed_verdict?: string; reason?: string } | null;
  load_observation: { preset_matches?: boolean; workspace_matches?: boolean; guard?: { status?: string } } | null;
  evidence: Array<{ path: string; present: boolean }>;
};
export type View = {
  run_id: string; run_path: string; manifest: { agent_id: string; status: string };
  source: Record<string, any>; image: Record<string, any> | null;
  summary?: Record<string, any> | null; source_diagnosis?: Record<string, any> | null;
  cases: Case[]; missing: string[];
};

export const trialVerdicts = (item: Case) => item.trials.map(row => `${row.execution_status}/${row.verdict}`).join('、') || '未记录';
export const observation = (item: Case) => item.review?.reason || item.trials.map(row => row.observation).join('；') || '未记录';
const routeFields = ['provider', 'model', 'reasoningEffort'] as const;
const routes = (item: Case) => item.actual_routes?.map(route =>
  routeFields.map(field => route?.[field] ?? null)) ?? null;

type Limit = (value: string) => void

function compareMethods(left: View, right: View, limit: Limit) {
  for (const field of ['executor', 'model'] as const) {
    const a = left.source[field], b = right.source[field];
    if (!a || !b) limit(`${field}: 未记录`);
    else if (a !== b) limit(`${field}: 不同`);
  }
  for (const field of ['review_mode', 'configured_capabilities', 'dependency_env', 'evaluation_implementation']) {
    const a = left.source[field], b = right.source[field];
    if (!a || !b) limit(`${field}: 未记录`);
    else if (!isDeepStrictEqual(a, b)) limit(`${field}: 不同`);
  }
  // 快照路径属于各自 Run；评审范围、模型与连接策略才是比较方法。
  const reviewMethod = (source: View['source']) => source.review_contract === undefined ? null
    : Object.fromEntries(['schema_version', 'effect_scope', 'source_scope', 'model_route', 'model_policy_sha256'].map(key => [key, source.review_contract?.[key]]));
  if (!isDeepStrictEqual(reviewMethod(left.source), reviewMethod(right.source))) limit('review_contract: 业务效果评估方法或评审模型策略不同');
  if (!isDeepStrictEqual(left.source.mcp_fixture ?? null, right.source.mcp_fixture ?? null)) limit('mcp_fixture: Mock 环境或冻结连接映射不同');
}

function compareOrigins(left: View, right: View, limit: Limit) {
  for (const [side, run] of [['left', left], ['right', right]] as const) {
    if (!run.source.source_ref && run.source.git_version?.dirty !== false) limit(`${side}: Git 来源不干净或未记录`);
    if (!run.source.program_origin?.commit) limit(`${side}: 平台程序来源未记录`);
    if (run.source.program_origin?.dirty !== false) limit(`${side}: 平台程序来源不干净或未记录`);
    if (run.missing.length) limit(`${side}: 缺少证据或记录（${run.missing.join('；')}）`);
  }
  if (left.source.program_origin?.commit !== right.source.program_origin?.commit)
    limit('program_origin: 平台程序提交不同');
  for (const field of ['image_build_fingerprint', 'local_image_id']) {
    const a = left.image?.[field], b = right.image?.[field];
    if (!a || !b) limit(`${field}: 缺少实际镜像证据`);
    else if (a !== b) limit(`${field}: 不同`);
  }
}

function compareCaseEvidence(left: View, right: View, a: Case, b: Case, limit: Limit) {
  const case_id = a.case_id
  for (const [side, item] of [['left', a], ['right', b]] as const) {
    if (!item.load_observation?.preset_matches || !item.load_observation?.workspace_matches)
      limit(`${case_id}: ${side} 缺少正确装载观察`);
    const source = side === 'left' ? left.source : right.source;
    if (source.declared_guard && item.load_observation?.guard?.status !== 'verified')
      limit(`${case_id}: ${side} 来源声明的 Guard 实际激活未验证`);
  }
  for (const [side, item] of [['left', a], ['right', b]] as const) {
    if (!item.actual_routes?.length) limit(`${case_id}: ${side} 缺少实际模型路由记录`);
    item.actual_routes?.forEach((route, index) => {
      const missing = routeFields.filter(field => typeof route?.[field] !== 'string' || !route[field]?.trim());
      if (missing.length) limit(`${case_id}: ${side} 第 ${index + 1} 轮实际模型路由未记录 ${missing.join(' / ')}`);
    });
  }
}

function compareCase(left: View, right: View, a: Case, b: Case, limit: Limit) {
  const case_id = a.case_id
  const frozen_contract_known = a.frozen != null && b.frozen != null;
  const frozen_contract_same = frozen_contract_known && isDeepStrictEqual(a.frozen, b.frozen);
  if (!frozen_contract_known) limit(`${case_id}: 缺少冻结 Case 口径`);
  else if (!frozen_contract_same) limit(`${case_id}: 冻结 Case 口径不同`);
  compareCaseEvidence(left, right, a, b, limit)
  if (!isDeepStrictEqual(routes(a), routes(b)))
    limit(`${case_id}: 实际模型路由不同（provider / model / reasoningEffort）`);
  if (!a.trials.length || !b.trials.length) limit(`${case_id}: 缺少 Trial 结果`);
  for (const [side, item] of [['left', a], ['right', b]] as const) {
    if (item.tool_calls?.some(call => call.status !== 'ok')) limit(`${case_id}: ${side} 工具调用失败或结果未知`);
  }
  return {
    case_id, frozen_contract_same,
    left_trials: a.trials, right_trials: b.trials,
    left_output: a.output, right_output: b.output,
    left_actual_routes: a.actual_routes, right_actual_routes: b.actual_routes,
    left_review: a.review, right_review: b.review,
    left_registered_tools: a.registered_tools, right_registered_tools: b.registered_tools,
    left_tool_calls: a.tool_calls, right_tool_calls: b.tool_calls,
    left_evidence: a.evidence, right_evidence: b.evidence,
    observed_change: isDeepStrictEqual(
      [trialVerdicts(a), a.review?.reviewed_verdict, observation(a), a.output],
      [trialVerdicts(b), b.review?.reviewed_verdict, observation(b), b.output],
    ) ? '记录相同' : '记录有差异',
  };
}

export function compareFrozenRuns(left: View, right: View) {
  if (left.manifest.agent_id !== right.manifest.agent_id) throw new Error('只能比较同一 Agent 的 Run');
  const limits: string[] = [];
  const limit = (value: string) => { if (!limits.includes(value)) limits.push(value); };
  compareMethods(left, right, limit)
  compareOrigins(left, right, limit)
  const leftCases = new Map(left.cases.map(item => [item.case_id, item]));
  const rightCases = new Map(right.cases.map(item => [item.case_id, item]));
  const shared = [...leftCases.keys()].filter(id => rightCases.has(id)).sort();
  const leftOnly = [...leftCases.keys()].filter(id => !rightCases.has(id)).sort();
  const rightOnly = [...rightCases.keys()].filter(id => !leftCases.has(id)).sort();
  if (!shared.length) limit('没有共同 Case');
  if (leftOnly.length || rightOnly.length) limit('选择的 Case 集合不同');
  const cases = shared.map(id => compareCase(left, right, leftCases.get(id)!, rightCases.get(id)!, limit))
  const comparable = cases.some(item => item.left_trials.length && item.right_trials.length);
  const causal_comparable = comparable && limits.length === 0;
  return { left_run: left.run_id, right_run: right.run_id, left_source: left.source, right_source: right.source,
    left_image: left.image, right_image: right.image, comparable, causal_comparable, limits, cases, left_only: leftOnly, right_only: rightOnly,
    left_missing: left.missing, right_missing: right.missing }
}
