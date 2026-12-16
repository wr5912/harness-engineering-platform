import { isAbsolute, join, posix } from 'node:path'
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { verifyImageInfo, inspectImage } from '@harness-engineering-platform/hep-deploy/image'
import { EVALUATION_QUEUE_FLAGS, EVALUATION_STARTUP_QUEUE_SECONDS, EVALUATION_STARTUP_WORK_SECONDS, InstanceRegistry,
  instancesRoot, instanceBelongsToWorkspace, PROGRAM_ROOT, sitesConfig, workspaceId } from './evaluation-workspace.mts'
import { EvaluationError, normalizeRuntimeRows, readJson, type EvaluationCase, type Executor, type RuntimeRow } from './evaluation-execution-evidence.mts'
import { effectiveNode, strictJson } from './source-contract.mts'
import { assertDirectModelAvailable, readModelPolicy, requiredEnvNames } from './run-record-policy.mts'
import { instanceProvenAbsent } from './scenario-analysis-instance.mts'
import { instanceWorkspaceEnvironment, processErrorDetail, ProcessTimeoutError, runCancellableProcess, startupTimeoutDetail } from './scenario-analysis-process.mts'
import { verifyRuntimeDshVersion } from './instance-execution.mts'
import { readDshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'

const adapter = import.meta.dirname
const commonDriver = join(PROGRAM_ROOT, 'packages/tooling/hep-deploy/platform-support/plugin/lib/dsh-eval-common.mjs')
const imageIdentityPattern = /^sha256:[0-9a-f]{64}$/
const instanceNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
type Json = Record<string, any>
type ProcessOptions = { inputText?: string; env?: NodeJS.ProcessEnv; critical?: boolean; onPoll?: () => void | Promise<void> }
type Schedule = { concurrency: number; parallel_cases: string[] }

export function evaluationInstanceCommand(_repo: string) {
  const override = process.env.DSH_EVAL_DSH_DEV
  return override !== undefined ? [override] : [effectiveNode(), '--experimental-transform-types', join(adapter, 'evaluation-instance.mts')]
}

function samePath(left: string, right: string) {
  try { return realpathSync(left) === realpathSync(right) } catch { return left === right }
}

export function evaluationProject(repo: string, name: string) {
  if (!instanceNamePattern.test(name)) throw new EvaluationError('实例名称格式无效')
  const id = workspaceId(repo)
  if (!id) return `dsh-dev-${name}`
  const scope = id === id.toLowerCase() ? id : createHash('sha256').update(id).digest('hex').slice(0, 24)
  return `hep-${scope}-${name}`
}

export function ownedEvaluationProject(repo: string, name: string, manifest: Json) {
  if (!instanceNamePattern.test(name) || manifest.name && manifest.name !== name || !instanceBelongsToWorkspace(repo, manifest)) {
    throw new EvaluationError(`实例 ${name} 不属于当前工作区或缺少可确认的迁移来源；未执行实例操作`)
  }
  const legacy = `dsh-dev-${name}`, expected = evaluationProject(repo, name)
  if (manifest.project && ![legacy, expected].includes(manifest.project)) throw new EvaluationError('实例 Compose 项目标识与当前工作区不一致')
  return manifest.project ?? legacy
}

export function instanceRuntimeBinding(identity: Json) {
  return { name: identity.instance_name, container_id: identity.generation.id,
    started_at: identity.generation.started_at, asset_digest: identity.asset_status.current_digest,
    runtime_generation: identity.business_control.runtime_generation,
    image: { local_image_tag: identity.image_tag, image_id: identity.image_id, build_fingerprint: identity.image_build_fingerprint, platform: identity.platform } }
}

function validStartReport(report: unknown): report is Json {
  if (!report || typeof report !== 'object') return false
  const value = report as Json
  return ['image_tag', 'image_id', 'image_ref', 'image_build_fingerprint', 'platform'].every(key => typeof value[key] === 'string')
}

export class EvaluationRuntime {
  readonly registry: InstanceRegistry
  readonly repo: string
  readonly signal: AbortSignal
  constructor(repo: string, signal: AbortSignal) {
    this.repo = repo
    this.signal = signal
    this.registry = new InstanceRegistry(PROGRAM_ROOT, repo, effectiveNode())
  }

  run(command: string[], timeout: number, { inputText, env, critical, onPoll }: ProcessOptions = {}) {
    const queue = EVALUATION_QUEUE_FLAGS.some(flag => command.includes(flag)) ? EVALUATION_STARTUP_QUEUE_SECONDS : undefined
    return runCancellableProcess(command, { timeout, cwd: this.repo, inputText, env, signal: critical ? undefined : this.signal,
      startupQueueSeconds: queue, onPoll })
  }

  async checked(command: string[], label: string, timeout: number, options?: ProcessOptions) {
    let result
    try { result = await this.run(command, timeout, options) }
    catch (error) {
      if (this.signal.aborted && !options?.critical) this.signal.throwIfAborted()
      const failure = error as Error & { code?: string; stderr?: string }
      const code = failure.code ?? ''
      if (!['ENOENT', 'EACCES', 'ETIMEDOUT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(code) && !(failure instanceof ProcessTimeoutError)) throw error
      const description = code === 'ETIMEDOUT' || failure instanceof ProcessTimeoutError ? 'TimeoutExpired' : 'OSError'
      const detail = command.includes('--startup-progress') ? startupTimeoutDetail(failure.stderr ?? '') : ''
      throw new EvaluationError(`${label} 未完成：${description}${detail}`)
    }
    if (result.returncode !== 0) throw new EvaluationError(`${label} 失败（退出码 ${result.returncode}）：${processErrorDetail(result.stderr, '子进程未提供错误说明')}`)
    return result
  }

  requiredEnvironment(contract: Json, policyPath?: string, model?: string, sourceCheck = false): string[] {
    if (sourceCheck) return [...contract.required_env_names]
    let policy
    try { policy = readModelPolicy(this.repo, contract.agent_id, policyPath, { contract }) }
    catch (error) {
      throw new EvaluationError(policyPath ? '当前来源的模型策略不可用，请核对设置 → 模型及实例策略'
        : '业务统一默认模型在当前来源中无法直连；请核对设置 → 模型，或提供平台生成的 --model-policy', { cause: error })
    }
    if (model && model !== policy.default?.model) throw new EvaluationError('--model 与实例默认模型不一致；此参数只记录预期，不切换 Runtime')
    try { assertDirectModelAvailable(contract, policy) }
    catch (error) { throw new EvaluationError('业务统一默认模型在当前来源中无法直连；请提供平台生成的 --model-policy', { cause: error }) }
    return requiredEnvNames({ ...contract, model_policy: policy })
  }

  async startInstance(source: string, name: string, options: { modelPolicy?: string; sourceRef?: string; mcpFixture?: string; frozenImage?: Json; instanceId?: string } = {}) {
    const command = [...evaluationInstanceCommand(this.repo), 'up', '--source', source, '--mode', 'eval', '--name', name]
    if (process.env.DSH_EVAL_DSH_DEV === undefined) {
      command.push('--startup-progress', '--evaluation-startup')
      if (options.instanceId) command.push('--instance-id', options.instanceId)
    }
    if (!options.mcpFixture) command.push('--business-control', join(this.repo, 'config/business-access.json'),
      '--business-identity-mode', 'development', '--business-access-mode', 'anonymous')
    const values = [['--model-policy', options.modelPolicy], ['--source-ref', options.sourceRef], ['--mcp-fixture', options.mcpFixture],
      ['--image-tag', options.frozenImage?.local_image_tag], ['--image-id', options.frozenImage?.image_id],
      ['--image-fingerprint', options.frozenImage?.build_fingerprint], ['--image-platform', options.frozenImage?.platform]]
    for (const [flag, value] of values) if (value) command.push(flag, value)
    const result = await this.checked(command, '启动 DSH 评测实例', EVALUATION_STARTUP_WORK_SECONDS, { env: instanceWorkspaceEnvironment(this.repo) })
    let report: unknown
    try { report = JSON.parse(result.stdout) } catch { throw new EvaluationError('DSH 启动结果不是 JSON') }
    if (!validStartReport(report)) throw new EvaluationError('DSH 启动结果缺少有效镜像身份')
    if (!imageIdentityPattern.test(report.image_id)) throw new EvaluationError('DSH 启动结果缺少有效镜像 ID')
    if (!imageIdentityPattern.test(report.image_build_fingerprint)) throw new EvaluationError('DSH 启动结果缺少有效构建指纹')
    if (report.image_ref !== report.image_id) throw new EvaluationError('DSH 启动结果的不可变镜像引用不一致')
    if (typeof report.workspace_path !== 'string' || !posix.isAbsolute(report.workspace_path)) throw new EvaluationError('DSH 启动结果缺少实际工作区路径')
    return report
  }

  async authenticationUrl(name: string) {
    const env = instanceWorkspaceEnvironment(this.repo)
    const result = await this.checked([...evaluationInstanceCommand(this.repo), 'url', name, '--non-interactive'], '取得 DSH 认证入口', 90, { env })
    const url = result.stdout.trim(), manifest = this.tryManifest(name)
    if (manifest?.business_control) {
      const entry = await this.checked([effectiveNode(), '--experimental-transform-types', join(adapter, 'business.ts'), '--entry',
        this.repo, manifest.agent_id, name], '核对 DSH 业务网关入口', 30, { env })
      if (url !== JSON.parse(entry.stdout).url) throw new EvaluationError('DSH 评测入口与已登记业务网关不一致')
      return url
    }
    try {
      const actual = new URL(url)
      if (actual.protocol === 'http:' && actual.hostname === '127.0.0.1' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?:\/|\?|$)/.test(url)
        && !actual.username && !actual.password && !actual.hash && (actual.pathname === '/' || actual.pathname === strictJson(sitesConfig(this.repo)).assistant)) return url
    } catch { /* URL is untrusted output. */ }
    throw new EvaluationError('DSH 认证入口格式无效')
  }

  tryManifest(name: string): Json | undefined {
    if (!instanceNamePattern.test(name)) throw new EvaluationError('实例名称格式无效')
    try { return this.registry.read(join(instancesRoot(this.repo), name)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }

  async stopInstance(name: string, expectedId?: string) {
    const command = evaluationInstanceCommand(this.repo), env = instanceWorkspaceEnvironment(this.repo)
    try {
      const before = this.tryManifest(name)
      if (process.env.DSH_EVAL_DSH_DEV === undefined) {
        if (!before && instanceProvenAbsent(name, { repo: this.repo })) return true
        if (!expectedId || before && (before.mode !== 'verification' || before.instance_id !== expectedId)) return false
        const result = await this.run([...command, 'delete', '--evaluation-cleanup', name, '--expected-instance-id', expectedId], 180, { env, critical: true })
        if (result.returncode !== 0) return false
        const receipt = JSON.parse(result.stdout)
        return receipt.name === name && receipt.deleted === true && receipt.registration_deleted === true
      }
      const stopped = await this.run([...command, 'stop', name], 180, { env, critical: true })
      if (stopped.returncode !== 0) return false
      if (!this.tryManifest(name)?.business_control) return true
      return (await this.run([...command, 'delete', name], 180, { env, critical: true })).returncode === 0
    } catch { return false }
  }

  async observeGeneration(name: string, manifest: Json) {
    const project = ownedEvaluationProject(this.repo, name, manifest)
    const directory = join(instancesRoot(this.repo), name), compose = join(directory, 'compose.yaml')
    const listed = await this.checked(['docker', 'ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format',
      '{"config":{{json (.Label "com.docker.compose.project.config_files")}},"directory":{{json (.Label "com.docker.compose.project.working_dir")}}}'],
    '核对现有 Compose 项目', 30)
    if (!listed.stdout.trim().split(/\r?\n/).filter(Boolean).every(line => {
      const value = JSON.parse(line)
      return typeof value.config === 'string' && isAbsolute(value.config) && samePath(value.config, compose)
        && typeof value.directory === 'string' && isAbsolute(value.directory) && samePath(value.directory, directory)
    })) throw new EvaluationError('同名 Docker 项目不属于当前实例登记；未读取或变更该容器')
    const container = manifest.container_name || (project === `dsh-dev-${name}` ? name : `${project}-dsh`)
    const observed = await this.checked(['docker', 'inspect', '--type', 'container', '--format',
      '{"id":{{json .Id}},"started_at":{{json .State.StartedAt}},"running":{{json .State.Running}},"actual_image":{{json .Image}},"project":{{json (index .Config.Labels "com.docker.compose.project")}}}', container],
    '核对现有实例运行代次', 20)
    const { id, started_at, running, actual_image, project: observedProject } = JSON.parse(observed.stdout)
    if (observedProject !== project || typeof id !== 'string' || typeof started_at !== 'string' || typeof running !== 'boolean') {
      throw new EvaluationError('目标实例的运行代次或项目归属未知；未执行评测')
    }
    return { directory, generation: { id, started_at, running }, actualImage: actual_image }
  }

  async existingIdentity(name: string, contract: Json, policyPath?: string, mcpFixture?: string, sourceCheck = false) {
    if (mcpFixture || sourceCheck) throw new EvaluationError('指定既有实例不能使用 Mock MCP 或纯来源校验')
    const manifest = this.tryManifest(name)
    if (!manifest) throw new EvaluationError(`未找到实例 ${name} 的登记，请先使用 hep instance up 创建实例`)
    const { directory, generation, actualImage } = await this.observeGeneration(name, manifest)
    const policy = readModelPolicy(this.repo, contract.agent_id, policyPath, { contract })
    const checked = await this.checked([effectiveNode(), '--experimental-transform-types', join(adapter, 'instance-assets.mts'), 'evaluation'], '核对指定评测实例', 60,
      { inputText: JSON.stringify({ contract, manifest, generation, directory, model: policy.default }) })
    if (!generation.running) throw new EvaluationError('指定实例当前未运行，无法评测')
    const id = manifest.image_id, fingerprint = manifest.image_build_fingerprint, platform = manifest.image_platform
    if (typeof id !== 'string' || !imageIdentityPattern.test(id)) throw new EvaluationError('指定实例缺少可核对的 Runtime 镜像 ID')
    if (actualImage !== id) throw new EvaluationError('指定实例实际运行的镜像 ID 与登记不一致')
    if (!imageIdentityPattern.test(fingerprint ?? '') || !['linux/amd64', 'linux/arm64'].includes(platform)) {
      throw new EvaluationError('指定实例实际镜像指纹或平台与登记不一致')
    }
    const arch = platform === 'linux/arm64' ? 'arm64' : 'amd64'
    const image = inspectImage(id)
    if (verifyImageInfo(image, { id, arch, fingerprint }).length) throw new EvaluationError('指定实例实际镜像指纹或平台与登记不一致')
    verifyRuntimeDshVersion(id, String(readDshSourceLock(PROGRAM_ROOT).cli_version), undefined, 'managed')
    return { image_tag: manifest.image_tag || id, image_id: id, image_ref: id, image_build_fingerprint: fingerprint, platform,
      ...JSON.parse(checked.stdout), generation, workspace_path: manifest.workspace_path || (manifest.project_workspace_host ? '/work/project'
        : manifest.mounts?.analysis_workspace ? '/work/evaluation-run' : '/work/harness/workspace'), business_control: manifest.business_control }
  }

  async browserToolsImage(runtime: string) {
    const inspected = await this.checked([effectiveNode(), join(adapter, 'browser-tools.mts'), 'inspect-tools'], '核对浏览器工具镜像', 15, { env: process.env })
    const image = JSON.parse(inspected.stdout).id
    if (image) return image
    const role = await this.run(['docker', 'image', 'inspect', '--format', '{{index .Config.Labels "io.hep.runtime-role"}}', runtime], 15, { env: process.env })
    if (role.returncode === 0 && role.stdout.trim() === 'managed') {
      throw new EvaluationError('托管 Runtime 的浏览器评测需要先构建或导入对应架构的 hep-tools-browser 镜像')
    }
    return runtime
  }

  async driverCommand(executor: Executor, image: string, evidenceRoot: string): Promise<{ command: string[]; evidence: string }> {
    const override = process.env[`DSH_EVAL_${executor.toUpperCase()}_DRIVER`]
    if (override) return { command: [override], evidence: evidenceRoot }
    if (!existsSync(commonDriver) || !statSync(commonDriver).isFile()) {
      throw new EvaluationError('评测公共制品尚未准备；请运行 packages/tooling/hep-deploy/platform-support/hep platform prepare：packages/tooling/hep-deploy/platform-support/plugin/lib/dsh-eval-common.mjs')
    }
    if (executor === 'browser') image = await this.browserToolsImage(image)
    const driver = `dsh-eval-${executor}.mjs`, container = `/opt/dsh/apps/web/${driver}`
    return { command: ['docker', 'run', '--pull', 'never', '--rm', '-i', '--network', 'host', '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
      '--shm-size', '256m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--env', 'HOME=/tmp',
      '--user', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`, '--entrypoint', 'node',
      '--mount', `type=bind,src=${join(adapter, driver)},dst=${container},readonly`,
      '--mount', `type=bind,src=${commonDriver},dst=/opt/dsh/apps/web/dsh-eval-common.mjs,readonly`,
      '--mount', `type=bind,src=${join(adapter, 'evaluation-case-scheduler.mts')},dst=/opt/dsh/apps/web/evaluation-case-scheduler.mts,readonly`,
      '--mount', `type=bind,src=${evidenceRoot},dst=/work/evidence`, image, container], evidence: '/work/evidence' }
  }

  async runDriver(executor: Executor, authUrl: string, cases: EvaluationCase[], contract: Json, evidenceRoot: string, timeout: number, image: string,
    onCase: (id: string, value: RuntimeRow) => Promise<void>, schedule?: Schedule) {
    mkdirSync(evidenceRoot, { recursive: true })
    const { command, evidence } = await this.driverCommand(executor, image, evidenceRoot)
    const payload = { schema_version: '1.0', auth_url: authUrl, workspace: contract.workspace_path, preset_id: contract.preset_id,
      timeout_ms: timeout * 1000, evidence_root: evidence, cases, declared_guard: contract.guard ?? null,
      ...('business_entry' in contract ? { business_entry: contract.business_entry } : {}), ...schedule,
      ...(executor === 'api' ? { judge_preset_id: 'evaluation-judge', judge_model_route: contract.judge_model_route,
        ...(contract.required_mcp_tools?.length ? { required_mcp_tools: contract.required_mcp_tools } : {}) } : {}) }
    const onPoll = async () => {
      for (const item of cases) {
        const path = join(evidenceRoot, item.case_id, 'case-result.json')
        if (!existsSync(path) || !statSync(path).isFile()) continue
        const { rows } = normalizeRuntimeRows({ rows: [readJson(path)] }, [item], executor)
        await onCase(item.case_id, rows.get(item.case_id)!)
      }
    }
    const outerTimeout = timeout * cases.reduce((count, item) => count + item.inputs.length + 2, 0) + 90
    const observed = await this.checked(command, `${executor} 评测`, outerTimeout, { inputText: JSON.stringify(payload), onPoll })
    let value
    try { value = JSON.parse(observed.stdout) } catch { throw new EvaluationError(`${executor} 评测未返回 JSON`) }
    if (!value || !Array.isArray(value.rows)) throw new EvaluationError(`${executor} 评测缺少 rows`)
    return value
  }
}
