#!/usr/bin/env node
/** Compare two frozen Run views without changing either Run. */
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { compareFrozenRuns, trialVerdicts, observation, type Case, type View } from './run-comparison-model.ts'

const { left, right } = JSON.parse(readFileSync(0, 'utf8')) as { left: View; right: View };
const result = compareFrozenRuns(left, right)
const { limits, cases, comparable, causal_comparable, left_only: leftOnly, right_only: rightOnly } = result
const shared = cases.map(row => row.case_id)
const value = (item: unknown) => item === null || item === undefined || item === '' ? '未记录' : String(item);
const cell = (item: unknown) => value(item).replaceAll('|', '\\|').replaceAll('\n', '<br>');
const link = (path: string, label: string) => `[${label}](${posix.relative(right.run_path, path)})`;
const routeLabels = (item: Case) => item.actual_routes?.map(route =>
  `${value(route?.provider)} / ${value(route?.model)} / reasoningEffort=${value(route?.reasoningEffort)}`) || [];
const leftCases = new Map(left.cases.map(item => [item.case_id, item]));
const rightCases = new Map(right.cases.map(item => [item.case_id, item]));

const sourceFacts = (run: View) => {
  const trees = Object.entries(run.source.candidate_trees || {})
    .map(([name, tree]: [string, any]) => `${name}: ${value(tree.tree_sha256)}`).join('<br>') || '未记录';
  const actualModels = [...new Set(run.cases.flatMap(routeLabels))].join('、') || '未记录';
  return {
    'Run': link(`${run.run_path}/report.md`, run.run_id),
    'Git': `${cell(run.source.git_version?.commit)}；dirty=${cell(run.source.git_version?.dirty)}`,
    '固定运行来源': cell(run.source.source_ref ?? '当前工作树'),
    '接口环境': run.source.mcp_fixture ? `mock；冻结连接映射 ${cell(run.source.mcp_fixture.sha256)}，不代表真实业务系统` : '未声明 Mock 连接映射',
    '平台程序': `${cell(run.source.program_origin?.commit)}；dirty=${cell(run.source.program_origin?.dirty)}`,
    '执行与评审实现': run.source.evaluation_implementation
      ? link(`${run.run_path}/inputs.lock.json`, `已冻结 ${Object.keys(run.source.evaluation_implementation).length} 项文件`)
      : '未记录',
    'Candidate': trees,
    '执行器 / 预期模型': `${cell(run.source.executor)} / ${cell(run.source.model)}`,
    '评审方法': run.source.review_contract ? '业务效果与源码分别评估' : run.source.review_mode === 'ai' ? '历史综合证据复核' : cell(run.source.review_mode),
    '业务效果复核': cell(run.summary?.review_status),
    '源码诊断': run.source.review_contract ? `${cell((run.source_diagnosis ?? run.summary?.source_diagnosis)?.status)}；仅限所列审读范围，不改变业务效果判定` : '未单独记录',
    '实际模型路由': cell(actualModels),
    '实际镜像': `${cell(run.image?.image_build_fingerprint)}；${cell(run.image?.local_image_id)}`,
    '插件配置 / 依赖变量': `${cell(run.source.candidate_trees?.managed?.tree_sha256)}；${cell(JSON.stringify(run.source.dependency_env || {}))}`,
    '硬件 / 资源消耗': '未记录',
  };
};
const evidenceLinks = (items: Case['evidence']) => items.length
  ? items.map(item => item.present ? link(item.path, posix.basename(item.path)) : `${cell(item.path)}（缺失）`).join('、')
  : '未记录';
const leftFacts = sourceFacts(left), rightFacts = sourceFacts(right);
const markdown = [
  '## 与之前版本的对比', '',
  '这是两次 Run 的观察性对照；模型、执行器、镜像、输入口径或环境有差异时，不能单独归因于 Harness。', '',
  '| 来源 | 旧版 | 新版 |', '| --- | --- | --- |',
  ...Object.entries(leftFacts).map(([name, oldValue]) =>
    `| ${name} | ${oldValue} | ${rightFacts[name as keyof typeof rightFacts]} |`),
  '',
  `- 共同 Case：${shared.join('、') || '无'}；仅旧版：${leftOnly.join('、') || '无'}；仅新版：${rightOnly.join('、') || '无'}。`,
  `- 可观察对照：${comparable ? '有共同 Case 结果' : '缺少共同 Case 结果'}；因果归因：${causal_comparable ? '条件一致，但仍需结合实验设计判断' : '受下列限制，不能认定 Harness 单独导致差异'}。`,
  ...limits.map(item => `- 限制：${cell(item)}`),
  '',
  '| Case | 冻结口径 | 旧 Trial / 复核 | 新 Trial / 复核 | 实际工具调用 | 观察 | 旧证据 | 新证据 |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ...shared.map(id => {
    const a = leftCases.get(id)!, b = rightCases.get(id)!;
    const decision = (item: Case) => `${trialVerdicts(item)} / ${value(item.review?.reviewed_verdict)}`;
    const change = cases.find(item => item.case_id === id)!.observed_change;
    const calls = (item: Case) => item.tool_calls?.map(call => `${call.name}: ${call.status}${call.error_code ? `(${call.error_code})` : ''}`).join('、') || '未调用';
    return `| ${cell(id)} | ${isDeepStrictEqual(a.frozen, b.frozen) ? '相同' : '不同'} | ${cell(decision(a))} | ${cell(decision(b))} | 旧：${cell(calls(a))}；新：${cell(calls(b))} | ${change}；旧：${cell(observation(a))}；新：${cell(observation(b))} | ${evidenceLinks(a.evidence)} | ${evidenceLinks(b.evidence)} |`;
  }),
  ...(shared.length ? [] : ['| - | - | - | - | - | 无共同 Case | - | - |']),
  '',
].join('\n');

process.stdout.write(JSON.stringify({ ...result, markdown }))
