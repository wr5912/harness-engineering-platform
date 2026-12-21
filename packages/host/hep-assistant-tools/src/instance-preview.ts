type Input = Record<string, any>

function launchModel(input: Input, value: Input) {
  const port = value.plan?.port
  const selected = value.model_selection, hash = value.model_policy_hash
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('实例预览缺少有效端口，请重新提交操作')
  if (!selected || typeof selected.provider !== 'string' || !selected.provider || typeof selected.model !== 'string' || !selected.model
    || selected.reasoningEffort !== undefined && (typeof selected.reasoningEffort !== 'string' || !selected.reasoningEffort)
    || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error('实例预览缺少已核对的模型设置，请重新提交操作')
  if (input.model_selection && (input.model_selection.provider !== selected.provider || input.model_selection.model !== selected.model
    || input.model_selection.reasoningEffort !== selected.reasoningEffort)) throw new Error('实例预览模型与请求不一致，请重新提交操作')
  return { port, model_selection: selected, expected_model_policy_hash: hash }
}

function businessIdentity(input: Input, value: Input) {
  if (!['authenticated', 'anonymous'].includes(value.access_mode)) throw new Error('业务实例预览缺少访问方式，请重新核对')
  if (!['development', 'published'].includes(value.identity_mode)) throw new Error('业务实例预览缺少身份验证阶段，请重新核对')
  const accessProtocol = value.access_protocol ?? 'http'
  if (!['http', 'https-only'].includes(accessProtocol) || input.access_protocol && input.access_protocol !== accessProtocol) {
    throw new Error('业务实例预览访问协议与请求不一致，请重新核对')
  }
  const providerDigest = value.provider_config_sha256
  if (Object.values(input.provider_bindings ?? {}).some(Boolean) && (typeof providerDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(providerDigest))) {
    throw new Error('业务实例预览缺少提供方配置摘要，请重新核对')
  }
  if (input.feedback_mode === true && value.plan?.business_control?.feedback_mode !== true) throw new Error('业务实例预览缺少评测反馈模式，请重新核对')
  return { access_mode: value.access_mode, access_protocol: accessProtocol, identity_mode: value.identity_mode,
    ...(providerDigest ? { expected_provider_config_sha256: providerDigest } : {}) }
}

function freezeLaunch(input: Input, value: Input, source: string, launchConfirmation: Input) {
  const model = launchModel(input, value)
  const business = input.operation === 'create' || input.business_control === true || Boolean(value.plan?.business_control)
  if (!business) return { ...input, ...launchConfirmation, business_control: false, expected_source_id: source, ...model }
  const digest = value.plan?.business_control?.source_digest
  if (typeof digest !== 'string' || !digest) throw new Error('业务实例预览缺少来源摘要，请重新核对')
  if (input.workspace_mode !== undefined) {
    const capability = value.workspace_capability
    if (!capability || capability.workspace_mode !== input.workspace_mode || capability.permission_mode !== input.workspace_mode) {
      throw new Error('实例预览缺少匹配的工作区能力，请重新预览并创建符合权限声明的实例')
    }
  }
  return { ...input, ...launchConfirmation, business_control: true, expected_source_id: source, ...model, expected_source_digest: digest,
    ...(input.operation === 'create' ? businessIdentity(input, value) : {}) }
}

function requireInstanceSource(input: Input, preview: any) {
  const value = preview?.value
  if (!value || value.name !== input.name || value.operation !== input.operation) throw new Error('实例预览与请求对象不一致，请重新提交操作')
  const source = value.plan?.source_id ?? value.source_id
  if (typeof source !== 'string' || !source || !source.startsWith('business:') || input.source?.startsWith('experiment:')
    || input.operation === 'create' && !input.source || input.source && input.source !== source) {
    throw new Error('实例预览必须使用当前 business:<agent-id>[@<40位commit>] 来源；旧 experiment: 来源已停用')
  }
  if (Array.isArray(value.plan?.missing_env_names) && value.plan.missing_env_names.length && input.allow_missing_env !== true) {
    throw new Error('缺少实例必需环境变量，请补齐配置后重新预览')
  }
  return { value, source }
}

function freezePublishedPluginSelection(input: Input, plan: Input) {
  if (input.plugin_release === undefined) return {}
  const release = input.plugin_release === 'none' ? null : input.plugin_release
  const selection = plan.plugin_profile
  if (!selection || selection.release !== release || typeof selection.expected !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(selection.expected)) {
    throw new Error('插件发布批次与预览不一致，请重新核对')
  }
  return { expected_plugin_profile: selection.expected }
}

function freezeInstanceOperation(input: Input, preview: any): Input {
  const { value, source } = requireInstanceSource(input, preview)
  const launch = value.plan?.launch_digest
  const launchConfirmation = typeof launch === 'string' && /^sha256:[a-f0-9]{64}$/.test(launch) ? { expected_launch_digest: launch } : {}
  if (['create', 'start', 'restart'].includes(input.operation)) return freezeLaunch(input, value, source, launchConfirmation)
  if (input.operation === 'stop') {
    if (!['running', 'stopped', 'absent', 'failed'].includes(value.observed_state) || !value.observed_at) throw new Error('实例预览缺少当前状态，请重新提交操作')
    return { ...input, expected_source_id: source, expected_state: value.observed_state }
  }
  if (input.operation === 'reload') {
    const asset = value.plan?.current_asset_digest, generation = value.plan?.generation_digest, hash = value.model_policy_hash
    if (typeof asset !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(asset)
      || typeof generation !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(generation)
      || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error('重载预览缺少来源、运行代次或模型摘要，请重新核对')
    return { ...input, ...launchConfirmation, expected_source_id: source, expected_asset_digest: asset,
      expected_generation_digest: generation, expected_model_policy_hash: hash, ...freezePublishedPluginSelection(input, value.plan) }
  }
  if (input.operation === 'delete') {
    const identity = value.instance_id
    if (typeof identity !== 'string' || !/^(?:[a-f0-9]{32}|legacy:[a-f0-9]{64})$/.test(identity)) {
      throw new Error('实例删除预览缺少实例标识，请重新预览')
    }
    return { ...input, expected_source_id: source, expected_instance_id: identity }
  }
  throw new Error('未知实例操作')
}

export function freezeInstancePreview(action: string, input: Input, preview: any): Input {
  if (action === 'run') return freezeInstanceOperation(input, preview)
  const requested = input.items, results = preview?.value?.previews
  if (!Array.isArray(requested) || !requested.length || !Array.isArray(results) || results.length !== requested.length) {
    throw new Error('批量实例预览与请求不一致，请重新提交操作')
  }
  const items = requested.map((item: Input, index: number) => {
    const result = results[index]
    if (!result?.ok) throw new Error(`实例 ${item?.name ?? index + 1} 预览失败，请核对后重新提交批量操作`)
    return freezeInstanceOperation(item, result)
  })
  return { ...input, items }
}
