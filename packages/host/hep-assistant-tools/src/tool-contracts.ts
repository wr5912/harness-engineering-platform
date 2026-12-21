import { z } from 'zod'
import { feedbackEvidenceActions, feedbackReadActions } from '@harness-engineering-platform/hep-context/platform-rpc'
export { feedbackEvidenceActions, feedbackReadActions } from '@harness-engineering-platform/hep-context/platform-rpc'
import { retiredResearchAction } from '@harness-engineering-platform/hep-assets/agent-actions'
import { businessCasesSchema } from '@harness-engineering-platform/hep-assistant-tools/business-cases'
import { DECISION_EXTRACTION_CONTRACT } from '@harness-engineering-platform/hep-evaluation/decision-contract'

export const compactMcpActions = new Set(['saveCompositionDraft', 'publishComposition', 'withdrawComposition', 'deleteComposition', 'bindCompositionDrafts', 'seedThreatCompositions', 'dryRunComposition'])

export type AssistantDomain = 'agents' | 'instances' | 'mcp' | 'browser'
type MapValue = Record<string, any>
const migrationActions = ['engineering/inspect-migration', 'engineering/read-migration', 'engineering/prepare-migration', 'engineering/apply-migration', 'engineering/prepare-fusion', 'engineering/apply-fusion', 'engineering/prepare-improvement', 'engineering/status', 'migrations/inspect', 'migrations/read', 'migrations/preview', 'migrations/apply', 'migrations/status', 'migrations/resolve', 'assets/build-preview', 'assets/build', 'assets/dependencies/prepare']
export const assistantActions: Record<AssistantDomain, readonly string[]> = {
  agents: ['repositories/sync-preview', 'evidence/export', 'business/list', 'business/detail', 'business/read', 'business/quality', 'compute-variants/list', 'compute-variants/resolve', 'compute-variants/status', 'compute-variants/finalize', 'sdk/start', 'sdk/status', 'sdk/stop', 'sdk/list', 'sdk/guide', ...migrationActions, ...feedbackReadActions, 'feedback/draft-save', 'versions/migration-plan', 'versions/migration-apply', 'documents/read', 'documents/inspect', 'documents/prepare', 'documents/apply', 'documents/status', 'documents/recover', 'research/read-reference', 'research/validate', 'legacy/inspect', 'decision/preview', 'list', 'detail', 'edit/read', 'edit/preview', 'edit/apply', 'cases/list', 'cases/read', 'cases/update', 'cases/delete', 'cases/renumber-preview', 'cases/renumber', 'cases/reorder-preview', 'cases/reorder', 'eval/preview', 'eval/start', 'eval/batch-start', 'eval/status', 'eval/cancel', 'runs/index', 'runs/delete', 'runs/show', 'runs/evidence', 'runs/report', 'runs/files', 'runs/read-file', 'runs/compare', 'runs/trace', 'assets/read-fixed', 'new', 'create', 'cases/create-context', 'cases/from-run', 'cases/create-preview', 'cases/create', 'datasets/source', 'datasets/preview', 'datasets/apply', 'datasets/list', 'datasets/read', 'datasets/review', 'datasets/export', 'decision/update', 'features/read-source', 'features/preview', 'features/proposal', 'features/apply', 'fusion/preview', 'fusion/prepare', 'fusion/resolve', 'fusion/recover', 'fusion/proposal', 'fusion/confirm', 'fusion/status', 'fusion/verify', 'fusion/finalize', 'tasks/capabilities', 'tasks/assembly-preview', 'tasks/assembly-apply'].filter(action => !retiredResearchAction(action)),
  instances: ['list', 'detail', 'url', 'logs', 'preview', 'batch-preview', 'run', 'batch',
    'runtime-images/list', 'runtime-images/inspect', 'runtime-images/validate', 'runtime-images/import',
    'runtime-images/select', 'runtime-images/usage', 'runtime-images/update-instance', 'runtime-images/rollback', 'runtime-images/prune'],
  mcp: ['development/prepare', 'development/checkpoint', 'development/verify', 'list', 'connectionGet', 'compositionGet', 'compositionRevision', 'compositionDefinition', 'configuration', 'saveConfiguration', 'test', 'resources', 'resourceTemplates', 'readResource', 'callTool', 'sources/list', 'sources/create', 'sources/refresh', 'sources/toggle', 'sources/components', 'sources/logs', 'sources/preview', 'sources/invoke', 'saveCompositionDraft', 'bindCompositionDrafts', 'publishComposition', 'withdrawComposition', 'deleteComposition', 'executeComposition', 'dryRunComposition', 'callPublishedComposition', 'compositionRun', 'compositionArtifact', 'compositionDetails', 'compositionSource', 'compositionGraph', 'control/status', 'control/saveConfiguration', 'control/restrict', 'control/reassess', 'control/release'],
  browser: ['inspect'],
}

const string = { type: 'string' }, strings = { type: 'array', items: string }, object = { type: 'object', additionalProperties: true }
const fields: MapValue = {
  apply_source_mcp: { type: 'boolean', description: '仅 reload：显式将当前来源的 MCP 服务连接同步到实例，保留其他 HOME 设置；默认保留实例原连接。先核对预览中的连接身份和实际装载。' },
  plugin_release: { type: 'string', description: '仅 reload。指定已保留的插件发布回执 SHA-256。传 none 恢复为 Harness 原有插件。预览和执行均绑定当前实例。' },
  training_files: { type: 'array', items: { type: 'object', required: ['path', 'sha256'], additionalProperties: false, properties: { path: string, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' } } }, description: 'prepare 归档的补充训练依赖，如模型配置、tokenizer 和状态构造器资源；逐文件核对摘要并保持原相对目录，不复制缓存或整个目录。已归档依赖随后从回执复用。' },
  version_number: { type: 'integer', minimum: 1, maximum: 999, description: '可选编号；启用 m/f 后只能等于当前代，创建同代 f 特性副本。省略时仍保留当前代；下一代 m 只能由用户明确 create_next_generation 创建，先处置未合并特性。随机后缀由平台生成。' },
  version_role: { type: 'string', enum: ['m', 'f'], description: '同一 Agent、同一版本号只允许一个 m，可有多个 f；同号副本为 f，明确创建下一代为 m。不同后缀不能用于额外创建 m。' },
  create_next_generation: { type: 'boolean', description: '仅用户明确要求创建下一代时为 true，不因融合或采纳自动设置。' },
  feature_dispositions: { type: 'array', items: { type: 'object', required: ['experiment_id', 'decision', 'reason'], properties: { experiment_id: string, decision: { type: 'string', enum: ['defer', 'reject'] }, reason: string } } },
  source_ref: { type: 'string', pattern: '^git:[a-f0-9]{40}$', description: '可选，核对 source 所选 Git tag 或 commit 对应的提交；当前业务工作树省略。' },
  evaluation_source: { type: 'string', enum: ['source', 'current'], description: '默认 source 沿用所选来源的 Case；current 明确用当前工作区 Case 评测固定 Candidate，所选口径随 Run 冻结。' },
  mcp_fixture: { type: 'object', required: ['schema_version', 'mode', 'connections'], additionalProperties: false, properties: {
    schema_version: { type: 'integer', const: 1 }, mode: { type: 'string', const: 'mock' }, connections: { type: 'array', minItems: 1, items: {
      type: 'object', required: ['server_id', 'original_url', 'url'], additionalProperties: false,
      properties: { server_id: string, original_url: string, url: string, enabled: { type: 'boolean' } },
    } },
  }, description: '显式 Mock 连接映射，只投影本次评测 Runtime。原地址必须精确匹配所选来源；保留工具公开名，禁止凭据字段。两侧比较使用相同映射字节。' },
  target: object, mapping: { type: 'array', items: object }, uncovered: strings, offset: { type: 'integer' }, model_bindings: object, project_workspace: object, role_instructions: object,
  resolutions: { type: 'array', items: object }, test_files: strings,
  renames: { type: 'array', minItems: 1, items: { type: 'object', required: ['from', 'to'], additionalProperties: false, properties: { from: string, to: string } } },
  declaration_paths: strings, target_platform: string, target_image: string, fingerprint: { type: 'string', description: '来源或 Runtime 构建指纹。' },
  model_selection: { type: 'object', required: ['provider', 'model'], properties: { provider: string, model: string, reasoningEffort: string }, description: '原生模型选择，覆盖本次主角色选择；未传时使用指定版本绑定，再回落业务默认。' },
  source_diagnosis: { type: 'string', enum: ['always', 'on-failure'], description: '正式评测沿用默认 always。开发对照在 API 执行和 AI 复核下可显式用 on-failure，业务效果仍完整复核。需要每次源码诊断时显式用 always。' },
  profile: { type: 'string', enum: ['web', 'sdk'], description: '使用方式，默认web；sdk为同容器官方TypeScript SDK调用。' },
  case_ids: strings, critical_case_ids: strings, cases: strings, inputs: strings, artifacts: strings, parent_run_ids: strings, variant_run_ids: strings, run_ids: strings,
  fast: { type: 'boolean' }, enabled: { type: 'boolean' }, allow_missing_env: { type: 'boolean' },
  business_control: { type: 'boolean', description: '创建业务实例默认且必须经过统一网关；不能用 false 绕过网关。已有实例的生命周期沿用其登记。' },
  workspace_mode: { type: 'string', enum: ['read-only', 'workspace-write'], description: 'v4.4 托管 Web 的工作区权限。新实例默认 workspace-write，已有实例在省略此字段时沿用登记权限。评测以实际实例登记为准。' },
  access_mode: { type: 'string', enum: ['authenticated', 'anonymous'], description: '新建业务 Web 实例默认 anonymous，可通过统一网关免登录访问。' },
  access_protocol: { type: 'string', enum: ['http', 'https-only'], description: '新建业务 Web 实例默认 HTTP。配置固定 IP 和证书签发后可选仅 HTTPS，登录方式独立设置。' },
  identity_mode: { type: 'string', enum: ['development', 'published'], description: '业务实例身份验证阶段。' },
  feedback_mode: { type: 'boolean', description: '创建开发调试实例时可启用原生评分的评测反馈入口。' },
  provider_bindings: { type: 'object', additionalProperties: false, properties: {
    authentication: string, identityTrust: string, riskAssessment: string, accessAuthorization: string,
  }, description: '创建业务实例时使用的已登记提供方 ID。' },
  feedback_id: { type: 'string', pattern: '^feedback-[a-f0-9-]{36}$' },
  source_digest: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
  case_draft: { type: 'object', additionalProperties: false, required: ['title', 'conditions', 'inputs', 'expected_behavior', 'basis'],
    properties: { title: string, conditions: string, inputs: strings, expected_behavior: string, basis: string } },
  min_runs_per_case: { type: 'integer' }, max_pass_rate_drop_pp: { type: 'number' }, min_resource_reduction_pct: { type: 'number' }, allow_model_change: { type: 'boolean' }, generation: object,
  execution_mode: { type: 'string', enum: ['code-only', 'hybrid'] },
  model_roles: { ...object, description: 'hybrid 必填 {language,decision}；每项 provider/model/reasoning_effort，decision 另需 checkpoint_sha256/state_constructor_sha256/calibration_sha256。使用 generation_contract。' },
  decision_training: { ...object, description: '中算力真实训练回执 {path,sha256}；按 generation_contract.decision_training 回收数据、日志与工件。缺失时不认定训练完成或具备 end 条件。' },
  port: { type: 'integer' }, tail: { type: 'integer' }, cursor: { type: 'integer' }, limit: { type: 'integer' },
  case_cursor: { type: 'integer', minimum: 0 },
  arguments: { ...object, description: '使用 test 或 sources/components 返回的真实工具 inputSchema，不猜测参数。' },
  input: { ...object, description: '业务工具输入，使用当前工具目录返回的 inputSchema。' },
  plan: object, selection: { type: 'object', required: ['id', 'version'], properties: { id: string, version: { type: 'string', enum: ['draft', 'published'] }, versionId: string }, description: '编排来源 {id,version:draft/published}；固定历史版本使用 {id,version:published,versionId:实际版本ID}，身份来自当前目录。' },
  workflow: string, task: { ...object, description: '沿用 datasets/read 的 {id,semantics}；semantics=recommended_decision 或 observed_action。' },
  questions: { ...object, description: '沿用公开决策合同的命名问题映射，每题含 type/instructions/criteria?。' },
  targets: { ...object, description: '与 questions 名称精确对应；每题只含 label、basis、probabilities?、status(reviewed/rejected)、decision_time_reviewed。' },
  split: { type: 'string', enum: ['unassigned', 'train', 'development', 'calibration', 'test'] },
  evaluation_cases: z.toJSONSchema(businessCasesSchema, { io: 'input' }),
  edits: { type: 'array', items: { type: 'object', required: ['path', 'content', 'expected_sha256'], additionalProperties: false,
    properties: { path: string, move_to: { ...string, description: '可选：将 path 移动到同一业务 Harness 内尚不存在的路径，同时保存 content 并同批更新引用；摘要取源文件，目标须先读取为不存在，不能移动 harness.yaml。' }, content: { type: ['string', 'null'], description: '修改后完整文件正文，不能省略或只提供补丁；null 表示按原摘要删除当前业务 Harness 内单个文件，不能同时 move_to。空字符串仍表示保存空文件。' }, expected_sha256: { type: ['string', 'null'], description: 'edit/read 返回的原始摘要；新文件为 null，删除必须是现有文件的摘要。' } } } },
  features: { type: 'array', items: { type: 'object', required: ['id', 'title', 'description'], additionalProperties: false,
    properties: { id: string, title: string, description: string, source_refs: strings, evidence_refs: strings, change: string } } },
  ops: { type: 'array', items: { type: 'object', properties: { op: { type: 'string', enum: ['set', 'unset'] }, path: strings, value: {} }, required: ['op', 'path'] } },
  draft: { ...object, description: '按 list 返回的现有编排结构及已装载业务扩展编辑；由 compositionConfig 校验。' },
  bindings: object, artifact_export: object, files: { type: 'array', items: object }, configuration_edits: { type: 'array', items: object },
  items: { type: 'array', items: object }, expected_device_ids: strings, required_case_ids: strings, required_tool_names: strings,
  image: { type: 'string', description: 'Docker 镜像 tag 或 immutable image ID。' },
  image_tag: { type: 'string', description: '已核验的 Runtime 镜像显示别名；可省略并使用 image_id。' },
  image_ids: { ...strings, description: '可选：只清理明确列出的 immutable image ID；执行时仍复核全部引用。' },
  archive: { type: 'string', description: 'docker save 产生的本地镜像归档绝对路径。' },
  instance: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$', description: '目标实例名。' },
  arch: { type: 'string', enum: ['amd64', 'arm64'] },
  environment: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$', description: '本地 Runtime 选择环境，默认 lab。' },
  dry_run: { type: 'boolean', description: 'Runtime 镜像清理默认仅预览候选及保护原因；显式 false 执行未被引用镜像的清理。' },
  agents: { type: 'array', items: object }, scope: object, deniedActions: strings,
  runs: { type: 'array', items: { type: 'object', required: ['run_id', 'artifacts'], properties: { run_id: string, artifacts: { type: 'array', items: { type: 'object', required: ['path'], properties: { path: string, source_sha256: string } } } } } },
  feedback_ids: { ...strings, description: '当前 Agent 任务授权的反馈编号，批量请求须使用 page。与 feedback_id 二选一。' },
  page: { type: 'object', additionalProperties: false, properties: {
    offset: { type: 'integer', minimum: 0, description: '首页为 0，续页沿用上一页的 next_offset。' },
    limit: { type: 'integer', minimum: 1, maximum: 16, description: '每页制品和反馈的合计条数，默认 8。' },
    snapshot_sha256: { ...string, description: '续页必填，取首页回执的快照摘要。' },
  } },
  sessionId: string, restrictionId: string, reason: string, action: string, instanceName: string, instance_name: string, compositionIds: strings,
}
type Hint = [actions: string, input: string, note?: string]
const hints: Record<AssistantDomain, Hint[]> = {
  browser: [['inspect', 'target actions screenshot timeout_ms', '检查已登记的平台页面或业务实例；仅使用角色、标签、文本、占位符或 test id 定位器。locator 与 wait_for 可用 frame_title 精确选择 iframe；重名时必须显式提供 0 起的 frame_index（0–99），省略时要求唯一，不自动取首尾。timeout_ms 是一次核验的总时限，默认 30 秒。页面动作结果未知时先只读验证业务状态。结果包含快照、操作记录、截图和失败阶段，截图进入原生图片上下文；不接受 CSS、JS 或 evaluate。']],
  instances: [
    ['list', ''], ['detail url', 'name', '名称已知时直接读取详情。需要核对登记入口且详情未提供时读取 url。'], ['logs', 'name tail', '按目标实例读取日志尾部，管理工具默认 40 行。已有状态回执足够时直接使用状态回执；排障需要更多行时显式指定 tail（1–500）。'],
    ['preview run', 'name operation source port allow_missing_env business_control access_mode access_protocol identity_mode workspace_mode model_selection apply_source_mcp plugin_release feedback_mode provider_bindings', 'operation=create/start/stop/restart/reload/delete；reload 只重载运行中实例，内部先预览并绑定资产和运行代次摘要，保留 HOME、会话、端口、模型和网关身份，核验实际加载回执；批量逐项返回结果，不自动重放失败或未知写请求；创建必须传明确的 business:<agent-id> 来源；需要固定版本时使用 business:<agent-id>@<Git tag或commit>，旧 experiment: 来源直接拒绝。创建业务实例默认且必须经过统一网关，默认 access_mode=anonymous、identity_mode=development；可明确选择 authenticated 或 published。需要保存任务文件时使用开发调试实例，可传 workspace_mode=workspace-write 核对实际能力；来源声明的种子只用于首次初始化，否则创建空目录。核对 workspace_capability 中 DSH 容器路径与权限，通过实际业务实例完成写入。网关不可用时说明原因并修复配置，禁止省略参数或传 false 改为直连。独立研究评测使用 agents/eval 入口，不用业务实例创建接口绕过网关。用户要求最新或当前工作树时使用 source=business:<agent-id>，先用 business/detail 读取实际业务目录和可选 Git tags；只有用户选择固定版本时才加 @tag 或 @commit。对既有实例显式选择 source 会重新解析该选择；省略 source 则沿用已登记版本。直接调用 run 即可由平台内部预览并核对模型、业务来源摘要、工作区能力与访问设置，按 DSH 原生权限执行；无需另调 preview 或额外索取确认。业务实例创建后用 instances/url 取统一网关入口，不要把容器直连端口当作业务链接。'],
    ['batch-preview batch', 'items', 'items 为多个与 run 相同的操作对象；逐项核对结果，部分失败不能称为全部完成。'],
    ['runtime-images/list', 'environment arch', '列出本机 Docker 镜像并标记标准 Runtime、架构、构建指纹和校验 warning；只读，不改变镜像或实例。'],
    ['runtime-images/inspect runtime-images/validate', 'image environment arch', '读取指定 tag 或 image ID 的实际元数据，校验当前程序所需 Runtime 指纹；warning 只提示，不把 dirty/锁漂移转换为拒绝。'],
    ['runtime-images/import', 'archive environment arch', '导入本地 docker save 归档并复用现有 image.mts 严格核对架构和构建指纹；不自动拉取或构建。'],
    ['runtime-images/select', 'image environment arch', '将已通过标准 Runtime 校验的镜像设为指定环境新实例默认值；既有实例保持登记的镜像。校验 warning 时保留当前默认值并回传候选。'],
    ['runtime-images/usage', 'image_id', '读取实例登记与 Docker 原生工作区引用，返回实际 image_id 对应实例及其他工作区引用数量，不停止或修改实例。'],
    ['runtime-images/update-instance', 'instance image_id image_tag fingerprint arch environment', '显式把目标实例切换到已核验镜像并保留前一镜像回退记录；复用 dsh-dev image-switch 的锁内切换与恢复，保留 HOME、会话、来源和业务资产。来源 dirty 或登记漂移只记录 warning。'],
    ['runtime-images/rollback', 'instance environment', '将实例回退到本次切换前登记的 Runtime 镜像；结果未知时先读取实例状态和回执，不自动重放。'],
    ['runtime-images/prune', 'environment dry_run image_ids', '默认预览清理候选及保护原因；dry_run=false 使用原生 Docker 删除候选。默认镜像、实例和容器引用、回退及进行中切换引用均保留，不强制删除。'],
  ],
  mcp: [
    ['development/prepare', '', '把当前任务选中的 LFX 源码准备到任务暂存。续作时从本会话存档恢复缺失文件，按 restored_files 核对。编辑回执中的流程和模块，固定依赖按返回的版本核对。'],
    ['development/checkpoint', 'test_files', '把当前未验编辑和选定的 test_*.py 存入原管理会话，供同一任务续作。暂停前使用。源码或测试变更后再次校验才可确认写回。'],
    ['development/verify', 'test_files', '复核当前草稿或发布与准备时的版本、源码和依赖，校验 Python 语法，并在本会话保留可审查的候选。test_files 为任务暂存中的 test_*.py 文件名，使用无外部网络的 Python unittest 执行。省略时沿用已选测试，空列表只做静态校验。'],
    ['list', 'section idPrefix cursor limit', '用于发现或盘点，默认每页 20 项。section 取 compositions 或 connections。可按 ID 前缀筛选，续页原样传 nextCursor，全部范围核对时读至无游标。游标过期按原筛选重新开始。已知对象直接读取 compositionGet 或 connectionGet。'],
    ['connectionGet', 'serverId', '读取单个连接的登记及最近观测状态。要主动验证发现或实际 Schema 时使用 test。'],
    ['compositionGet', 'compositionId toolName', '按编排 ID 或工具名读取草稿、发布状态、当前发布版本和字符串 revision。流程、源码、配置分别按 compositionGraph、compositionSource、compositionDefinition 阅读。'],
    ['compositionRevision', '', '只读取编排并发校验 revision。创建新编排时使用。'],
    ['compositionDefinition', 'compositionId version versionId', '读取当前发布或草稿的原始扁平配置。version 取 draft/published，可传 versionId 核对当前发布。准备编辑时读取；仅核对状态使用 compositionGet。'],
    ['configuration', 'serverId groupId section revision offset limit', '默认返回 revision 及服务和分组数量。指定 serverId 或 groupId 读取公开配置和索引。未知 ID 时按 section=servers/groups 分页查看 ID，续页传 nextOffset 作为 offset 并带原 revision。凭据值通过 MCP 管理页面维护。'],
    ['saveConfiguration', 'ops revision', 'revision 取 configuration；ops={op:"set"|"unset"|"deleteGroup",path:string[],value?:any}[]。新增取 serverCount 或 groupCount 为索引，更新取对应对象 index，删除服务用 unset。分组值为 {id,members:[{serverId,names,resourceUris,resourceTemplates}]}，成员来自实际目录。已保存分组 ID 固定，删除用 {op:"deleteGroup",path:["groups",分组ID]}，成功后可新建。回读目标验证，冲突时先按目标读取 revision。凭据及 Header 值由页面维护。'],
    ['test', 'serverId toolName', '主动发现服务的工具与输入合同。已知工具名时传 toolName，只取该工具的发现结果。'],
    ['resources resourceTemplates sources/list', 'serverId', 'serverId 来自当前配置。'],
    ['sources/components sources/logs sources/refresh', 'serverId sourceId'],
    ['readResource', 'serverId uri'], ['callTool', 'serverId toolName arguments', '先读取实际工具 inputSchema，再传 arguments；执行遵循 DSH 原生权限。'],
    ['sources/create', 'serverId name specUrl', '向当前配置的管理服务创建 OpenAPI 来源。'],
    ['sources/toggle', 'serverId sourceId enabled'], ['sources/preview sources/invoke', 'serverId sourceId toolName arguments', '按 sources/components 返回的组件合同提供参数。'],
    ['saveCompositionDraft', 'compositionId newId revision draft', '已有编排须处于草稿状态，从 compositionDefinition 取草稿配置和 revision。编辑当前发布须先下架并转为草稿。新建从 compositionRevision 取 revision，省略 compositionId，可用 newId 指定稳定 ID。写入后凭回执 ID 定向核对。'],
    ['bindCompositionDrafts', 'instanceName compositionIds revision', '登记当前 LFX 草稿摘要与实际实例来源，用于端到端联调。指定实例经分组发现和调用当前草稿。草稿、实现或来源变化后重新绑定。compositionIds=[] 解除绑定。'],
    ['dryRunComposition executeComposition', 'compositionId version versionId revision input', 'version 取 draft/published，使用当前 revision，可传 versionId 核对当前发布。草稿 dry 回执包含 candidateDigest 和实现摘要，供发布确认。'],
    ['publishComposition', 'compositionId version revision input expectedCandidateDigest expectedImplementationDigest', '发布已保存的 draft。将本次 dry 回执中的 candidateDigest 和 version.implementationDigest 分别传入期望字段，发布通过后才切换当前版本。'],
    ['withdrawComposition deleteComposition', 'compositionId revision', '使用 compositionGet 返回的身份与 revision。下架须先核对已发布父编排与在途调用，成功后只保存草稿。删除适用于草稿，解除引用且无在途运行时清理该编排资产目录。运行结果按原 Run 查询。清理失败时先回读目录与登记，再使用原 compositionId 和最新 revision 核对。'],
    ['callPublishedComposition', 'toolName input', '提案从当前目录核对实际发布版本及合同摘要，确认时按原版本和 DSH 原生权限执行。'],
    ['compositionSource', 'selection path expected_sha256', '省略 path 列实际源码目录；selection.version 取 draft/published，可传 versionId 核对当前发布；path 和 expected_sha256 使用目录回执。仅读实际文件，不执行。'],
    ['compositionGraph', 'compositionId version versionId', '读取实际控制流程图。version 取 draft/published，可传 versionId 核对当前发布。查询不执行节点。'],
    ['compositionRun', 'run_id'], ['compositionArtifact', 'run_id artifactId'],
    ['compositionDetails', 'run_id node_id offset limit', '按运行回执中的节点 ID 分页读取原始明细，以 offset 加已返回条数续读至 total，不把摘要当完整明细。'],
    ['control/status', '', '读取基础许可、风险事实、限制与真实实例回执；定时任务不在首期覆盖范围。'],
    ['control/saveConfiguration', 'revision enabled agents', '使用 control/status 的字符串 revision 和当前 agents 规则；只修改开放与基础授权，不发送凭据。'],
    ['control/restrict', 'scope deniedActions reason', 'scope 至少指定 workspaceId、agentId、subjectId；使用已登记实例及主体，动作 read/write/publish。'],
    ['control/reassess', 'sessionId action', '重新评估当前 Session 的指定动作；不会执行或重放业务。'],
    ['control/release', 'restrictionId sessionId action', '重新评估后仅解除所选限制，其他约束保留；未知副作用先查实际结果，不能以恢复操作补发业务。'],
  ],
  agents: [
    ['evidence/export', 'runs feedback_id feedback_ids page', '先用 runs/files 和 feedback/list 核对所选证据。批量导出时保持 runs、feedback_ids 和 page.limit 相同，按回执的 page.next_offset 和 page.snapshot_sha256 续读。收齐同一快照的全部页并校验文件摘要，再用原生 Shell 或 Python 统计，把结果保存到 output_directory。'],
    ['repositories/sync-preview', '', '预览当前任务所选业务仓库的分支、远端提交和变更文件；由操作者在目标仓库旁核对并确认快进。'],
    ['business/list', '', '读取业务仓当前主线 Harness 清单及 Git 提交、资产摘要。'],
    ['compute-variants/list', '', '读取已登记算力变体的名称、编号、固定业务 Git 来源和父版。'],
    ['compute-variants/resolve', 'source_id', '核对选中的变体真实业务仓路径、只读状态和 64 位资产摘要。业务来源 business:<agent>/variants/<VAR>，固定版本加 @<40位提交>。'],
    ['compute-variants/status', 'request_id', '回读当前管理会话的原变体生成请求、目录、固定父版和已完成步骤。'],
    ['compute-variants/finalize', 'request_id expected_candidate_sha256', '仅限用户已从平台发起生成的当前请求。使用刚核对的 64 位变体资产摘要，校验依赖与构建，固定到本地业务 Git 并自动登记。同一请求可回读和续做。'],
    ['business/detail', 'agent_id source', '读取 business-agents 的 Harness 路径、提交、文件和 Git tags。agent_id 读取当前工作树。读取固定父版本时传 source=business:<agent-id>@<tag或commit>，核对返回的 source_id 与实际提交。'],
    ['business/read', 'agent_id source path', '按 business/detail 的 files 读取原生 Harness 文件。当前工作树使用 agent_id，固定版本使用与详情一致的 source=business:<agent-id>@<tag或commit>。'],
    ['business/quality', 'agent_id path offset expected_worktree_sha256', '进入指定智能体的源码开发或审查时，读取当前业务工作树的静态检查。报告规则、数量和主要文件位置给该智能体的开发者。agent_blocking_total 是该智能体出现在门禁失败回执中的发现数，优先报告 blocking 为 true 的位置。path 可限定为相对 Harness 根的单个文件；续读使用 next_offset 和 source.worktree_sha256。检查器不可用时明确说明。'],
    ['engineering/inspect-migration', 'source', '固定已选来源的快照，读取逐文件清单及摘要。'],
    ['engineering/read-migration', 'source_id fingerprint path', '按此前实际清点的来源标识与指纹读取文件。'],
    ['engineering/prepare-migration', 'operation_id target donor fingerprint files', 'donor、fingerprint 取原迁入检查回执，files 每项为 donor_path 和 path。'],
    ['engineering/apply-migration', 'operation_id expected_plan_sha256', '按原迁入计划对业务仓进行条件写入并回读。'],
    ['engineering/prepare-fusion', 'operation_id target donor files', 'target 使用业务工作树；donor 使用固定 Git 来源；files 每项声明 donor_path 和 path。准备后保存原计划摘要。'],
    ['engineering/apply-fusion', 'operation_id expected_plan_sha256', '使用准备阶段原编号与摘要；实际读取和条件写入由业务资产域核验。'],
    ['engineering/prepare-improvement', 'operation_id target feedback_id goal', '从实际反馈记录固定业务来源与改进目标；回归与结案另用正式入口。'],
    ['engineering/status', 'operation_id', '重新读取原工程意图、计划摘要和实际阶段。'],
    ['migrations/inspect', 'source', 'source 为来源描述对象：本地目录、Git 仓库、归档或文本材料。固定来源后仅清点，不执行来源脚本；本地/归档用path，Git用url/ref，文本用text/filename；沿返回的 source_id 和 fingerprint 读取。模型绑定先读取 platform_agents context 的 model_catalog，使用实际业务 provider/model 与 reasoning 档位，不读取内部运行配置猜测。'],
    ['migrations/read', 'source_id fingerprint path offset limit', '使用 inspect 返回的真实来源身份和路径；文本按回执继续读取，二进制仅返回摘要等元信息。'],
    ['migrations/preview', 'source_id fingerprint target files mapping case_ids evaluation_cases model_bindings project_workspace role_instructions uncovered scope_limitations', '先完整清点关键引用，再提交目标与完整资产修改。target.kind=new-agent 或 new-version；既有 Agent 使用明确的可继承 EXP 和固定 Git 来源。case_ids 引用已有代表 Case，evaluation_cases 追加新 Case，两者合并验证。uncovered 只列待实现的关键来源行为；未做原框架A/B、固定来源样例未使用的框架能力放 scope_limitations，框架包被DSH替代等非目标资产用 omitted、required:false准确标明。files 使用正文或固定 source_path；返回固定目标和 operation_id、preview_sha256，不表示已迁移完成。'],
    ['migrations/apply', 'operation_id expected_preview_sha256', '原样使用 preview 的 apply_input；中断或结果未知先查 migrations/status，沿同一 operation_id 续作，不另建目标。'],
    ['migrations/status', 'operation_id experiment_id', '读取迁移目标、发布、构建、实例及 Run 的真实进度；资产变化后旧验证不代表当前版本通过。'],
    ['migrations/resolve', 'operation_id experiment_id expected_candidate_sha256 resolutions', '在原迁移版本核对待办，用当前Candidate摘要和resolutions提交依据。沿status.unresolved_items原索引提供mapping_index或uncovered_index之一、notes和实际case_ids。disposition=converted（默认）表示已转换，native表示已由原生能力承接，可带target；outside-scope仅处理当前明确范围之外的限制，不能改source/target或声称已实现，保留原状态并由status.scope_limitations单列。不得将遗漏的关键来源行为排除出用户目标。原关键Case和解决项Case仍须由当前真实Run全部通过。结果未知先查status，同一来源不重复创建版本。'],
    ['assets/build-preview assets/build', 'experiment_id entry_path expected_candidate_sha256 expected_preview_sha256', 'experiment_id 使用 business:<agent-id>[@tag或commit]。对业务 Harness 的 Managed TypeScript 受控构建；Git tag 或固定提交只读，可预览不可构建。先预览，执行使用返回的资产与预览摘要；不执行来源 package scripts。'],
    ['assets/dependencies/prepare', 'experiment_id target_image target_platform declaration_paths', '从实际 Candidate 的锁定依赖声明自动准备标准 Runtime 依赖；declaration_paths 可选，用于核对完整发现清单，不用于跳过部分依赖。target_image 只接受当前标准镜像，target_platform=linux/amd64 或 linux/arm64。不执行来源安装 Hook；回执明确目标环境、准备结果与缺口，不代表业务通过。'],
    ['list', '', '业务仓清单的兼容入口；优先使用 business/list。'], ['detail', 'agent_id source_id', 'source_id 使用 business:<agent-id> 或 business:<agent-id>@<Git tag>；省略时读取当前业务工作树。实例实际加载来源另查实例。'],
    ['documents/inspect', 'path', '只读体检指定相对目录或文件，根目录用点号。按 findings、unscanned 和 limitations 核对；无入站引用不构成删除依据。动态消费者和语义内容由助手另行审阅。'],
    ['documents/prepare', 'changes', 'changes 明确列出 update/move/delete；每项 path 和 expected_sha256 来自当前读取，新文件为 null。update 提供 content，move 提供 to，需要修订相对链接时同时提供移动后的 content。移动或删除时同批修订直接引用；专用资产走专用入口。返回逐文件预览、恢复依据和 apply_input，不修改文档。'],
    ['documents/apply', 'operation_id expected_plan_sha256', '在用户已授权的整理范围内原样使用 prepare.apply_input；执行前复核源文件和引用。结果未知先 status，不能重新准备并重放。'],
    ['documents/status', 'operation_id', '只读查询原整理状态与逐文件摘要。'],
    ['documents/recover', 'operation_id expected_plan_sha256', '先 status 核对原操作，仅恢复本次涉及且未被并行修改的文件；保留其他改动。'],
    ['documents/read', 'path cursor limit source_sha256', '只读当前数据工作区文档或当前会话附件。path 使用工作区相对路径或模型输入中原生附件 read_path；不传 Session ID。支持 Markdown/TXT、文本 PDF、DOCX。按 blocks 的页/段号及片段偏移引用来源；has_more=true 时用 next_cursor 与 source_sha256 连续读取，不能将首段当作全文。扫描件、图片及复杂排版以 warnings 为准；不执行文件，也不创建知识资产。'],
    ['research/read-reference', 'topic', 'topic=controlled-improvement/evaluation-and-evidence/inheritance-and-fusion/compute-variants/decision-samples。'],
    ['research/validate', 'experiment_id'], ['legacy/inspect', 'path', '仅检查 data evolution/history/imports 内的既有材料，不执行旧代码。'],
    ['new', 'agent_id name description role evaluation_cases profile', '先查 tasks/capabilities 复用已有能力；evaluation_cases 使用实际业务测试，ID 使用单段大写场景缩写和 001～999 三位序号（如 U-CHAT-001），身份测试由平台创建；inputs 为单轮字符串或按轮次排列的字符串数组，多行文字不等于多轮。'],
    ['sdk/start', 'source instance_id input session_id request_id', '启动同容器官方 TypeScript SDK 调试。request_id 固定，重试必须保持同一请求；刷新只用 sdk/status 查询，不重放输入。'],
    ['sdk/status sdk/stop', 'operation_id', '停止会关闭本次 Runtime，保留 HOME；结果未知时核对原实例，不自动重跑。'],
    ['sdk/list sdk/guide', 'source', 'source 必须指向 SDK 型版本，返回该版本的调试记录或业务集成用 TypeScript 调用示例与接入说明。开发 DSH 插件和工具时，读取锁定 Runtime 的插件与工具公开合同。'],
    ['create', 'agent_id parent_experiment_id parent_ref research_question version_number version_role create_next_generation feature_dispositions expected_governance_sha256', 'parent_ref 使用固定 git:<40位commit>，从同一提交完整继承 Candidate；启用 m/f 后默认同代 f，历史版本也可派生。只有用户明确创建下一代才传 create_next_generation:true，从当前 m 派生并逐项填写未合并特性的 defer/reject 和原因；最新代 m/f 均可编辑，历史代只读。'],
    ['edit/read', 'source_id path', '读取单文件内容、SHA-256 和可编辑状态。当前工作树使用 source_id=business:<agent-id>，固定版本使用 source_id=business:<agent-id>@<tag或commit>。'],
    ['edit/preview edit/apply', 'source_id edits', 'source_id 使用 business:<agent-id>。先 edit/read，提交实际文件正文和原摘要；只编辑业务仓当前 Harness，Git tag 只读。content:null 按原摘要删除单个文件；空字符串保存空文件。写入遵循 DSH 原生权限与当前任务范围。'],
    ['assets/read-fixed', 'agent_id experiment_id ref path', '仅用于历史 Experiment 或 Variant 资产。experiment_id 为 EXP 或 VAR 版本编号，ref 必须为固定 git:<40位commit>。省略 path 可列目录。当前业务仓的固定版本使用 business/detail 与 business/read，单文件摘要可通过 edit/read 获取。'],
    ['cases/list cases/create-context', 'agent_id experiment_id', '新增时从 create-context 返回的 case_id_suggestions 选择所属场景编号；无法推导时明确有业务含义的英文缩写，不使用 NEW/XXX。切换场景后重新选择对应建议。'], ['cases/read', 'agent_id experiment_id case_id'],
    ['cases/reorder-preview cases/reorder', 'experiment_id scene case_ids expected_sha256', '仅调整单一场景中现有用例的顺序。case_ids 必须为该场景全部 ID 的完整排列，摘要来自 cases/list。按原文块移动，保留编号、正文、注释、fast 标记及其他场景；已是目标顺序时不写入。返回顺序和摘要，不返回整份正文。'],
    ['cases/renumber-preview cases/renumber', 'experiment_id renames expected_sha256', '仅用户明确授权改号时使用。renames 为 {from,to} 数组；先预览映射再保存，不传整份文件。只改当前用例标题编号，正文及历史 Run、历史出处不变；当前正文直接引用另行核对，目标编号不得已占用。'],
    ['cases/delete', 'experiment_id case_id expected_sha256', '先 cases/read 核对用例及原摘要。删除当前共用用例，至少保留一个；历史 Run 冻结口径与结果不变。写入沿用版本治理及摘要校验。'],
    ['cases/from-run', 'agent_id experiment_id run_id case_id'],
    ['feedback/list', 'agent_id instance_id feedback_id', '读取原生评分关联和平台整理状态。已知反馈编号时直接按编号读取。'],
    ['feedback/candidate-preview', 'feedback_id', '读取本条反馈的原生版本、会话、被评回复、所选轮次、登记来源、工具摘要和备注。结合业务规则起草输入与可核验的预期，由业务人员核对并收录。'],
    ['feedback/selected-trace', 'feedback_id', '仅在摘要不足时，按反馈编号读取已封存的所选轮次脱敏文本和工具回执，截止被评回复。轨迹不可用、附件正文未保留或证据仍不足时，说明具体缺项。'],
    ['feedback/draft-save', 'feedback_id source_digest case_draft', '仅在评测反馈发起的同一任务中保存候选草稿。先读取本条反馈；使用原样 source_digest、可重复的复测条件和多轮输入、可独立核验的预期及证据依据。缺少足够证据时说明缺项，待用户补齐。由用户回填、修改并确认后才写用例。'],
    ['cases/update cases/create-preview cases/create', 'agent_id experiment_id case_id title scene inputs expected_behavior fast expected_sha256 source_run_id source_case_id', '先读用例或 create-context，并按 evaluation-review 核对共用业务口径；预期写业务过程与结果模式，使用已核验 API 名称、operationId 或中文能力名，不绑定 MCP 运行时 ID、KEV 等实现路线或特定环境。inputs 为非空字符串数组，expected_sha256 取原文件摘要。新建先 create-preview。'],
    ['eval/preview eval/start', 'source source_ref evaluation_source mcp_fixture cases mode executor review source_diagnosis model model_selection compare_to artifact_export concurrency parallel_cases program_root instance_name', 'source=business:<agent-id> 或 business:<agent-id>@<Git tag或commit>；旧 experiment: 来源直接拒绝；cases 为 Case ID 数组。需要历史版本时直接选择 @tag 或 @commit；source_ref 仅核对所选 Git 版本的提交，当前工作树不传。evaluation_source=current 改用业务工作树当前评测用例，运行 Harness 仍采用 source 选择的版本。instance_name 可复用来源、模型、镜像及实际装载一致的既有实例，完成或取消均不停止该实例；不兼容 mcp_fixture。program_root 可指定已构建的隔离程序根，沿用平台模型投影和凭据注入；程序来源由 Run 如实封存。mcp_fixture 明确 Mock 边界并随 Run 封存，不修改原连接或 Candidate，不代表真实业务系统验收。model 是原有断言，model_selection 是本次主角色原生模型选择；省略时读取所选来源的版本绑定。source_diagnosis 默认 always，仅在明确需要开发对照且使用 executor=api 与 review=ai 时选 on-failure；正式评测沿用 always。preview 不执行评测，返回唯一预留 run_id。start 必须携带该 run_id 与相同参数，真实 Run 创建后返回同一编号。刷新、断线和旧请求恢复只能 status 查询；不存在或过期时重新 preview，不能重发原启动。旧 Skill 的 job_id 为旧输入名，以当前合同及真实回执为准。'],
    ['eval/batch-start', 'requests', '先逐项preview取得不同的run_id，每项固定source_ref和原参数，再启动1–8个独立Run；整批核对预留，按序创建，失败即停止未开始项。返回runs、failed和not_started；已创建Run不回滚。断线只逐项status查询，不自动重发整批；失败或未开始项须重新preview。'],
    ['eval/status eval/cancel', 'run_id', '使用预览及启动返回的同一Run ID。status也查询尚未启动或正在创建的预留；cancel可撤销未消费预留。旧job_id输入仅兼容查询原运行或取消原对象，不创建新评测。'], ['runs/index', 'agent_id experiment_id'],
    ['runs/delete', 'run_ids', '永久删除指定评测的结果、报告和证据，仅允许已结束且进程已退出的 Run；逐条返回 deleted 与 failed，部分失败只重试失败项。删除前核对用户指定的记录及范围。结果未知时先 runs/index 查询，不自动重放。'],
    ['runs/show', 'run_id case_id case_cursor', '只传 run_id 时返回冻结来源、判定计数和最多 20 条用例索引；需要更多候选时，以 next_case_cursor 续页。已知 case_id 时直接读取该用例的冻结口径和证据。'],
    ['runs/report runs/files', 'run_id'], ['runs/read-file', 'run_id path'],
    ['runs/evidence', 'run_id case_id filename'], ['runs/compare', 'left right case_id'], ['runs/trace', 'run_id path source_sha256 cursor limit session_log'],
    ['decision/preview decision/update', 'experiment_id content expected_sha256 status outcome expected_change_sha256', 'expected_sha256 原样使用 detail.decision.sha256；缺文件为 null，已有空文件仍为实际摘要。修改 status/outcome 时还须 detail 返回的 change 摘要；status=active/completed，outcome=adopt/continue/reject/inconclusive。'],
    ['features/read-source', 'experiment_id ref', '先省略 ref 获取来源文件，再逐个读取。'],
    ['features/preview', 'experiment_id features', '固定目标特性整理任务自动保存并回读；保留证据和未验证边界，不需人工确认。'],
    ['features/proposal', 'experiment_id'], ['features/apply datasets/apply', 'preview_id', '此操作由既有确认或固定目标专项保存流程办理；不要绕过原预览身份。'],
    ['versions/migration-plan', '', '盘点 security-operations-expert 的 027 身份，仅迁移当前完整且已固定的资产；返回缺失、残片、已迁移及阻塞项、引用字段、实例依赖和 plan_sha256，不改真实数据。'],
    ['versions/migration-apply', 'expected_plan_sha256 confirmed', '仅明确授权迁移时执行，使用最新 plan_sha256；依赖须先解除，历史 Run 和归档原文不改写。'],
    ['fusion/preview', 'agent_id parent_experiment_id parent_ref target_experiment_id research_question plan', '合并特性时 target_experiment_id 必须为同号现有 m，parent 为 f。先省略 plan 读取 inventory 和实际差异；新流程用 fusion/prepare 自动生成字节草稿，仅冲突经 fusion/resolve；旧 plan.edits 仍须包含实际修改及原摘要。合并 m 需要 build/load/capability 三类独立验证。融合 plan={sources:[{experiment_id,ref,decision:inherit/omit,reason}],features,conflicts:[{description,resolution}],checks:[{id,kind:build/load/capability,command?,cwd?,case_ids?}],evaluation_case_ids,evaluation_sha256}；command 是 argv 数组，如 ["node","--check","candidate/plugin.mjs"]，不经过 shell，不能把整行命令作为一个数组元素；来源和评测摘要使用实际读取值。'],
    ['fusion/proposal', 'agent_id parent_experiment_id'], ['fusion/status', 'experiment_id operation_id', '有 operation_id 时查询同一持久草稿、冲突、写入状态和恢复建议；否则查询目标版本验证状态。'],
    ['fusion/prepare', 'agent_id parent_experiment_id parent_ref target_experiment_id research_question plan', '先只读 preview 判断来源取舍，再 prepare 保存持久草稿。复用同一完整 plan（无需 edits），Git 自动合并固定来源和实际目标工作树。返回 operation_id、plan_sha256、冲突与可供 Beyond Compare 使用的快照包；不写 Candidate。'],
    ['fusion/resolve', 'operation_id expected_plan_sha256 resolutions', 'resolutions=[{path,decision:source/target/delete/content/result,reason,content?,expected_result_sha256?,mode?}]。仅提交冲突或明确要覆盖自动取舍的文件；result 只导入本操作 result 目录中的已知路径，必须提供输出摘要。保留目标用 target，删除用 delete；返回新的 plan_sha256。不要让模型往返纯复制文件全文。'],
    ['fusion/confirm', 'preview_id operation_id expected_plan_sha256 confirmed', '原生草稿传 operation_id、最新 expected_plan_sha256、confirmed=true；旧流程传 preview_id。重复确认返回同一已保存回执。结果未知先 status，不重建或重放。'],
    ['fusion/recover', 'operation_id expected_plan_sha256 confirmed recovery', '仅对中断操作恢复；recovery=rollback 只恢复仍与本次输出匹配的文件，存在并行修改则拒绝；complete 仅在全部文件、执行位与元数据均为预期输出时补记完成。先 status 核对，不自动重放。'],
    ['fusion/finalize', 'experiment_id expected_candidate_sha256 cleanup_features confirmed', '完成前读取 fusion/status 的当前 Candidate 摘要；构建、装载与能力回执须对应同一摘要及评测口径。完成同号 m 的融合只返回该 m 的 mainline_id，不生成下一代，不借用 f 的 Run 或结论。验收后明确传 cleanup_features=true、confirmed=true 清理对应 f 的当前 Candidate；须先解除实例与启用依赖，核对固定源码摘要，保留 Run、工件和历史原文。'],
    ['fusion/verify', 'experiment_id expected_candidate_sha256 check_id run_id'],
    ['datasets/source', 'run_id path source_sha256 source_identity_sha256 cursor limit decision_id content_sha256', `所有续读保留source_sha256与完整source_identity_sha256；指定path后不重复目录。大决策按read_input读取fragment，另保留content_sha256并完整拼接；来源Agent/版本/Run及Candidate/dirty由服务器固定。${DECISION_EXTRACTION_CONTRACT.source.limits}分片回执的read_input非空时直接用它续读，不扩大limit。`],
    ['datasets/preview', 'run_id path source_sha256 source_identity_sha256 samples skipped', '遵循 datasets/source 的 extraction_contract；可携来源页的完整身份摘要防止读取后改绑。固定 Run 专项自动保存并回读，样本仍为 suggested。'],
    ['datasets/list', 'run_id'], ['datasets/read', 'dataset_id'],
    ['datasets/review', 'dataset_id expected_sha256 record_id workflow task questions targets group_id split', 'AI 委托逐题复核，用于 functional_validation。先读取真实批次及完整决策前输入；大回执的 state_omitted 需按 read_input 调 datasets/source 完整续读后再判断。可同次修改题目与标签。每题 targets 只提供 label、basis、可选 probabilities、status(reviewed/rejected)、decision_time_reviewed；不提交 provenance、review、Session、模型或时间。身份及完整输入读取证据由真实会话记录；必须在读完后下一轮模型请求中判断，不能同一步并发读取与复核。不冒称人工或独立真值；没有概率证据时省略。保留原 group_id/split，除非用户已授权用途调整。'],
    ['datasets/export', 'dataset_id mode', 'mode=candidates/training/development/calibration/test。candidates 可导出候选，其余仅导出符合对应用途且已逐题复核的题目；保留实际复核方式，AI 委托复核用于功能验证，不等同人工或独立真值。'],
    ['tasks/capabilities', 'agent_id source server_id'],
    ['tasks/assembly-preview tasks/assembly-apply', 'target_source expected_candidate_sha256 files configuration_edits', 'files[{source,path,target_path?,expected_source_sha256,expected_target_sha256}]；configuration_edits[{path,content,expected_target_sha256}]，摘要取真实来源。'],
  ],
}

export function assistantActionContract(domain: AssistantDomain, action: string): { domain: AssistantDomain; action: string; input_schema: MapValue; instructions: string } {
  if (!assistantActions[domain].includes(action)) throw new Error('未知或已停用的领域操作合同')
  const hint = hints[domain].find(([names]) => names.split(' ').includes(action))
  if (!hint) throw new Error('未知的领域操作合同')
  const instructions = hint[2] ?? '使用先前实际返回的对象标识；缺少目标先查询目录。输入由原业务接口校验，错误时核对具体字段，不重放结果未知的写操作。'
  if (domain === 'browser' && action === 'inspect') return {
    domain, action,
    input_schema: {
      type: 'object', additionalProperties: false, required: ['target'], properties: {
        target: { oneOf: [
          { type: 'object', additionalProperties: false, required: ['kind', 'page'], properties: { kind: { type: 'string', const: 'platform' }, page: { type: 'string', enum: ['home', 'conversations', 'agents', 'evaluation', 'instances', 'gateway', 'mcp'] } } },
          { type: 'object', additionalProperties: false, required: ['kind', 'name'], properties: { kind: { type: 'string', const: 'instance' }, name: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' } } },
        ] },
        actions: { type: 'array', maxItems: 12, items: { oneOf: [
          { type: 'object', additionalProperties: false, required: ['action', 'locator'], properties: { action: { const: 'click' }, locator: { $ref: '#/$defs/locator' } } },
          { type: 'object', additionalProperties: false, required: ['action', 'locator', 'value'], properties: { action: { const: 'fill' }, locator: { $ref: '#/$defs/locator' }, value: { type: 'string', maxLength: 4096 } } },
          { type: 'object', additionalProperties: false, required: ['action', 'locator', 'key'], properties: { action: { const: 'press' }, locator: { $ref: '#/$defs/locator' }, key: { type: 'string', minLength: 1, maxLength: 80 } } },
          { type: 'object', additionalProperties: false, required: ['action', 'text'], dependentRequired: { frame_index: ['frame_title'] }, properties: {
            action: { const: 'wait_for' }, text: { type: 'string', minLength: 1, maxLength: 500 },
            frame_title: { type: 'string', minLength: 1, maxLength: 240, description: 'iframe title 精确匹配，省略 frame_index 时必须唯一。' },
            frame_index: { type: 'integer', minimum: 0, maximum: 99, description: '同一精确标题的 iframe 中，显式选择 0 起的 DOM 顺序索引；必须同时提供 frame_title。' },
          } },
        ] } },
        screenshot: { oneOf: [
          { type: 'object', additionalProperties: false, required: ['scope'], properties: { scope: { const: 'viewport' } } },
          { type: 'object', additionalProperties: false, required: ['scope'], properties: { scope: { const: 'full_page' } } },
          { type: 'object', additionalProperties: false, required: ['scope', 'locator'], properties: { scope: { const: 'element' }, locator: { $ref: '#/$defs/locator' } } },
        ] },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 120000, description: '入口解析、镜像校验、登录和页面检查共享总时限。超时后诊断清理另设 5 秒时限。' },
      },
      $defs: { locator: { type: 'object', additionalProperties: false, required: ['kind', 'value'], dependentRequired: { frame_index: ['frame_title'] }, properties: {
        kind: { type: 'string', enum: ['role', 'label', 'text', 'placeholder', 'test_id'] }, value: { type: 'string', minLength: 1, maxLength: 240 }, name: { type: 'string', maxLength: 240 }, exact: { type: 'boolean' },
        frame_title: { type: 'string', minLength: 1, maxLength: 240, description: 'iframe title 精确匹配，省略 frame_index 时必须唯一。' },
        frame_index: { type: 'integer', minimum: 0, maximum: 99, description: '同一精确标题的 iframe 中，显式选择 0 起的 DOM 顺序索引；必须同时提供 frame_title。' },
      } } },
    },
    instructions: hint[2]!,
  }
  const properties = Object.fromEntries(hint[1].split(' ').filter(Boolean).map(key => [key, fields[key] ?? (/^(?:.*_id|.*_sha256|.*_ref|agent_id|source|target_source|name|description|role|path|ref|content|title|scene|expected_behavior|mode|executor|review|model|compare_to|left|right|filename|status|outcome|operation|serverId|sourceId|componentId|compositionId|artifactId|toolName|specUrl|uri|version|revision|topic|variant_name|strategy|resource_metric|variant_model|variant_reasoning_effort|entry_path|check_id)$/.test(key) ? string : {})]))
  if (domain === 'mcp' && action === 'list') {
    properties.section = { type: 'string', enum: ['compositions', 'connections'] }
    properties.cursor = string
    properties.idPrefix = string
    properties.limit = { type: 'integer', minimum: 1, maximum: 50 }
  }
  if (domain === 'mcp' && action === 'configuration') {
    properties.groupId = string
    properties.section = { type: 'string', enum: ['servers', 'groups'] }
    properties.offset = { type: 'integer', minimum: 0 }
    properties.limit = { type: 'integer', minimum: 1, maximum: 50 }
  }
  if (domain === 'mcp' && ['compositionDefinition', 'compositionGraph'].includes(action)) properties.versionId = string
  if (action === 'eval/preview' || action === 'eval/start') {
    properties.program_root = { ...string, description: '可选的已构建程序根绝对路径；省略时使用当前平台程序。评测保留原生模型策略和凭据注入。' }
    properties.concurrency = { type: 'integer', minimum: 1, maximum: 8, description: '独立 Case 并发上限，默认1；只并行 parallel_cases，其他用例独占执行。' }
    properties.parallel_cases = { ...strings, description: '已确认互不影响的所选 Case ID；同一业务资源的写操作不得并行。' }
    if (action === 'eval/start') properties.run_id = { ...string, pattern: '^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$', description: '原样使用eval/preview返回的预留Run ID；无预留、已清理或过期时不得重发启动。' }
  }
  if (action === 'eval/batch-start') properties.requests = { type: 'array', minItems: 1, maxItems: 8, items: { ...assistantActionContract('agents', 'eval/start').input_schema, required: ['source', 'source_ref', 'run_id'] } }
  if (action === 'sdk/start') properties.input = { type: 'string', description: '本次真实调试输入。' }
  if (action === 'documents/prepare') properties.changes = { type: 'array', minItems: 1, maxItems: 100, items: {
    type: 'object', required: ['kind', 'path', 'expected_sha256'], additionalProperties: false, properties: {
      kind: { type: 'string', enum: ['update', 'move', 'delete'] }, path: string, to: string, content: string,
      expected_sha256: { type: ['string', 'null'], description: '当前源文件摘要；新增文件为 null。' },
    },
  } }
  if (action === 'documents/read') {
    properties.cursor = { type: 'string', description: '上一次回执的 next_cursor，绑定原文件摘要与位置。' }
    properties.limit = { type: 'integer', description: '本次最多返回的正文字符数，512–32768，默认16000。' }
  }
  if (action === 'decision/preview' || action === 'decision/update') properties.expected_sha256 = { type: ['string', 'null'], description: 'detail.decision.sha256；缺文件为 null，已有空文件使用返回的实际摘要。' }
  if (action === 'migrations/inspect') properties.source = { type: 'object', required: ['kind'], properties: {
    kind: { type: 'string', enum: ['local', 'git', 'archive', 'text'] }, path: { ...string, description: 'local/archive 使用本机绝对路径，git 也可用本地仓库路径。' },
    url: { ...string, description: 'git 远程仓库地址，不能包含凭据。' }, ref: { ...string, description: 'git 分支或提交，服务端固定实际提交；省略为 HEAD。' },
    text: { ...string, description: 'text 来源的完整材料。' }, filename: { ...string, description: 'text 来源的相对文件名，省略为 source.txt。' },
  } }
  if (action === 'migrations/preview') {
    properties.scope_limitations = { ...strings, description: '本次明确范围边界，如默认未执行原框架A/B、固定来源样例未使用的框架能力；不替代关键来源行为的 uncovered。' }
    properties.target = { type: 'object', required: ['kind', 'agent_id'], properties: {
      kind: { type: 'string', enum: ['new-agent', 'new-version'] }, agent_id: string,
      name: { ...string, description: 'new-agent 必填名称。' }, description: { ...string, description: 'new-agent 必填用途。' }, role: { ...string, description: 'new-agent 必填角色正文。' },
      parent_experiment_id: { ...string, description: 'new-version 必填可继承普通 EXP。' }, parent_ref: { ...string, description: 'new-version 必填固定 git:<40位提交>。' }, research_question: { ...string, description: 'new-version 必填本次迁移的业务问题。' },
    } }
    properties.files = { type: 'array', items: { type: 'object', required: ['path'], properties: {
      path: { ...string, description: '相对 Candidate；harness.yaml 或 dsh/workspace、dsh/presets、dsh/managed 内文件。' },
      content: { ...string, description: '完整 UTF-8 正文，与 source_path 二选一。' }, source_path: { ...string, description: '本次来源清点 entries[].path 的 POSIX 相对路径，例如 version_tool.py；不能使用绝对路径，与 content 二选一。' },
      source_sha256: { ...string, description: '复制来源文件时必须使用清点返回的摘要。' }, executable: { type: 'boolean' },
    } } }
    properties.mapping = { type: 'array', items: { type: 'object', required: ['source', 'target', 'status'], properties: {
      source: string, target: string, status: { type: 'string', enum: ['converted', 'native', 'pending', 'omitted'] }, notes: string, required: { type: 'boolean' },
    } } }
    properties.model_bindings = { type: 'object', required: ['main'], properties: { main: fields.model_selection, presets: { type: 'object', additionalProperties: fields.model_selection } } }
    properties.project_workspace = { type: 'object', required: ['path'], properties: { path: { ...string, description: 'Candidate 内已选入的项目种子目录，如 dsh/workspace/project。' } } }
    properties.role_instructions = { type: 'object', additionalProperties: string, description: 'Preset ID 到 Candidate 内角色文件的映射；主角色默认指向 dsh/workspace/AGENTS.md。' }
  }
  if (action === 'fusion/recover') properties.recovery = { type: 'string', enum: ['rollback', 'complete'] }
  if (action === 'fusion/resolve') properties.resolutions = { type: 'array', items: { type: 'object', required: ['path', 'decision', 'reason'], properties: {
    path: string, decision: { type: 'string', enum: ['source', 'target', 'delete', 'content', 'result'] }, reason: string, content: string, expected_result_sha256: string, mode: { type: 'integer', description: '普通文件 420（0644），可执行文件 493（0755）。' },
  } } }
  if (action === 'migrations/resolve') properties.resolutions = { type: 'array', items: { type: 'object', required: ['notes', 'case_ids'], properties: {
    mapping_index: { type: 'integer', description: 'status.unresolved_items返回的原mapping索引，与uncovered_index二选一。' }, uncovered_index: { type: 'integer', description: 'status.unresolved_items返回的原uncovered索引，与mapping_index二选一。' },
    disposition: { type: 'string', enum: ['converted', 'native', 'outside-scope'], description: '省略为converted；outside-scope只说明当前明确范围，不表示实现，不允许提供target，仍须保留真实Case依据。' }, target: string, notes: string, case_ids: strings,
  } } }
  if (action === 'business/quality') {
    properties.offset = { type: 'integer', minimum: 0 }
    properties.expected_worktree_sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' }
    return { domain, action, input_schema: { type: 'object', properties, required: ['agent_id'], additionalProperties: false }, instructions }
  }
  const feedbackEvidence = feedbackEvidenceActions.some(candidate => candidate === action)
  return { domain, action, input_schema: { type: 'object', properties, ...(action === 'eval/start' ? { required: ['source', 'run_id'] } : ['eval/status', 'eval/cancel'].includes(action) ? { required: ['run_id'] } : feedbackEvidence ? { required: ['feedback_id'] } : {}), additionalProperties: !feedbackEvidence },
    instructions }
}
