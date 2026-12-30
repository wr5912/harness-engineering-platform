import { DEFAULT_BRANDING } from '../../../host/hep-branding/contracts/defaults.ts'
import { readFileSync } from 'node:fs'

const harnessIcon = `data:image/svg+xml;base64,${readFileSync(new URL('../../../host/hep-web/assets/harness-logo.svg', import.meta.url)).toString('base64')}`

type BootstrapState = {
  plan: any; planRequest: string; checking: boolean; applying: boolean; entering: boolean; needsAccount: boolean
  normalUrl: string; savingRepositories?: boolean; repositoryDraftRevision?: string | null; savedRepositories?: string;
  poll?: ReturnType<typeof setInterval>
}

function bootstrapView() {
  const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
  const form = get<HTMLFormElement>('setup'), root = get<HTMLInputElement>('root')
  const installation = document.body.hasAttribute('data-installation-repositories')
  const repository = get<HTMLInputElement>('repository')
  const preview = get<HTMLButtonElement>('preview'), apply = get<HTMLButtonElement>('apply')
  const saveRepositories = get<HTMLButtonElement>('save-repositories')
  const status = get<HTMLElement>('status'), error = get<HTMLElement>('error'), progress = get<HTMLElement>('progress')
  const action = () => (form.querySelector('input[name=action]:checked') as HTMLInputElement).value
  const message = (text = '') => { error.textContent = text; error.hidden = !text }
  const useExisting = (path: string) => {
    root.value = path
    form.querySelector<HTMLInputElement>('input[value=existing]')!.checked = true
  }
  const enabled = (prefix: string) => get<HTMLInputElement>(`${prefix}-enabled`).checked
  const repositoryInput = (prefix: string) => enabled(prefix) ? {
    url: get<HTMLInputElement>(`${prefix}-url`).value.trim(),
    baseBranch: get<HTMLInputElement>(`${prefix}-base`).value.trim(),
    credentialRef: get<HTMLInputElement>(`${prefix}-credential`).value.trim(),
  } : null
  const repositories = () => ({ repositoryUrl: repository.value.trim(),
    businessRepository: repositoryInput('business'), businessPluginRepository: repositoryInput('business-plugin') })
  const values = () => ({ ...repositories(), action: action(), root: root.value.trim(),
    repositoryUrl: action() === 'clone' ? repository.value.trim() : undefined })
  function controls(state: BootstrapState) {
    const busy = Boolean(state.applying || state.entering || state.savingRepositories)
    for (const field of form.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input,button')) field.disabled = busy
    preview.disabled = state.checking || busy
    const canApply = installation ? state.savedRepositories === JSON.stringify(repositories()) : state.plan?.canApply
    apply.disabled = state.checking || busy || !canApply
    saveRepositories.disabled = state.checking || busy || state.repositoryDraftRevision === undefined
    get<HTMLButtonElement>('refresh').disabled = state.checking || busy
    get<HTMLElement>('repository-field').hidden = !installation && action() !== 'clone'
    repository.required = !installation && action() === 'clone'
    for (const prefix of ['business', 'business-plugin']) get<HTMLElement>(`${prefix}-fields`).hidden = !enabled(prefix)
    get<HTMLElement>('account').hidden = !state.needsAccount
  }
  function checks(items: any[], target: string) {
    const list = get<HTMLElement>(target)
    list.replaceChildren()
    for (const item of items ?? []) {
      const line = document.createElement('li'), label = document.createElement('strong'), detail = document.createElement('span')
      line.dataset.status = item.status
      label.textContent = `${item.status === 'ok' ? '已就绪' : item.status === 'missing' ? '缺少' : '需处理'} · ${item.label}`
      detail.textContent = item.detail || ''
      line.append(label, detail); list.append(line)
    }
  }
  function list(items: string[], target: string) {
    get<HTMLElement>(target).replaceChildren(...items.map(value => { const item = document.createElement('li'); item.textContent = value; return item }))
  }
  function renderRepository(target: string, binding: any) {
    const receipt = get<HTMLElement>(target)
    receipt.hidden = !binding
    receipt.textContent = binding
      ? `${binding.path}\n基线 ${binding.baseBranch} · ${binding.baseCommit}\n本地 ${binding.branch} · ${binding.commit} · 上游 ${binding.upstream}`
      : ''
  }
  function renderPlan(result: any) {
    checks(result.checks, 'plan-checks')
    list(result.plannedChanges ?? [], 'changes')
    renderRepository('business-preview', result.businessRepository)
    renderRepository('business-plugin-preview', result.businessPluginRepository)
    list((result.extensions ?? []).map((item: any) => `${item.id} · ${item.path}`), 'extensions')
    get<HTMLElement>('extensions-section').hidden = !result.extensions?.length
    get<HTMLElement>('planned-root').textContent = result.root
    get<HTMLElement>('plan').hidden = false
    if (!result.canApply) message('当前检查未通过，请按上方提示调整后重试。')
    status.textContent = result.canApply ? '检查完成。请核对将写入的内容。' : '当前条件尚不满足初始化。'
  }
  return { get, form, root, repository, apply, saveRepositories, status, progress, action, message, useExisting, values, repositories,
    controls, checks, renderPlan, installation }
}

async function bootstrapRequest(endpoint: string, body?: any) {
  const response = await fetch(`bootstrap/${endpoint}`, { credentials: 'same-origin', cache: 'no-store', ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
  let result: any
  try { result = await response.json() } catch { throw new Error('服务未返回有效响应，请核对启动终端。') }
  if (!response.ok || result.error && endpoint !== 'status') throw new Error(result.error || `请求失败（${response.status}）`)
  if (endpoint === 'status' && !['idle', 'applying', 'ready'].includes(result.phase)) throw new Error('初始化状态不可用，请核对启动终端。')
  return result
}

function bootstrapLifecycle(view: ReturnType<typeof bootstrapView>, state: BootstrapState, request: typeof bootstrapRequest, invalidate: () => void) {
  function acceptNormalUrl(value: unknown) {
    if (!state.entering && typeof value === 'string' && /^\/[a-z][a-z0-9-]*\/$/.test(value)) state.normalUrl = value
  }
  async function loginReady(target = state.normalUrl) {
    const response = await fetch(`${target}login`, { credentials: 'same-origin', cache: 'no-store' })
    return response.ok && response.headers.get('x-harness-bootstrap') !== '1' && !(await response.text()).includes('data-harness-bootstrap')
  }
  function stopPolling() {
    if (state.poll) clearInterval(state.poll)
    state.poll = undefined
  }
  function enterPlatform() {
    if (state.entering) return
    state.entering = true; state.applying = false
    const target = state.normalUrl
    stopPolling()
    view.controls(state); view.message()
    view.status.textContent = '工作区已准备，正在等待平台登录入口…'
    view.progress.hidden = false
    const started = Date.now()
    const probe = async () => {
      try {
        if (await loginReady(target)) { window.location.assign(target); return }
      } catch { /* 启动器切换服务期间短暂断开，继续等待实际登录入口。 */ }
      if (Date.now() - started > 120_000) view.status.textContent = '工作区已初始化，平台仍在启动。可查看启动终端；本页继续等待登录入口。'
      setTimeout(probe, 1500)
    }
    void probe()
  }
  function showStatus(current: any, initial: boolean) {
    acceptNormalUrl(current.normalUrl)
    if (initial) {
      invalidate()
      state.repositoryDraftRevision = current.repositoryDraftRevision
      view.root.value = current.root || ''
      view.repository.value = current.repositoryUrl || ''
      for (const [prefix, key] of [['business', 'businessRepository'], ['business-plugin', 'businessPluginRepository']]) {
        const preset = current[key]
        view.get<HTMLInputElement>(`${prefix}-enabled`).checked = Boolean(preset)
        view.get<HTMLInputElement>(`${prefix}-url`).value = preset?.url ?? ''
        view.get<HTMLInputElement>(`${prefix}-base`).value = preset?.baseBranch ?? 'main'
        view.get<HTMLInputElement>(`${prefix}-credential`).value = preset?.credentialRef ?? ''
      }
      view.get<HTMLElement>('default-root').textContent = current.root || ''
      state.savedRepositories = JSON.stringify(view.repositories())
    }
    state.needsAccount = current.needsAccount === true
    view.checks(current.checks, 'initial-checks')
    if (current.phase === 'ready') { enterPlatform(); return }
    const wasApplying = state.applying
    state.applying = current.phase === 'applying'
    const initialized = current.checks?.some((item: any) => item.id === 'workspace.json' && item.status === 'ok')
    if (wasApplying && !state.applying && current.error && initialized) {
      view.useExisting(current.root)
      invalidate()
    }
    if (state.applying && !state.poll) state.poll = setInterval(() => { void refresh() }, 1200)
    if (!state.applying) stopPolling()
    view.progress.hidden = !state.applying
    view.status.textContent = state.applying ? '正在初始化工作区并准备平台，请保留此页面…'
      : view.installation ? '请核对 Git 地址并确认安装。' : '先检查工作区，再确认初始化。'
    if (current.error) view.message(current.error)
    view.controls(state)
    if (initial && view.action() === 'existing' && !state.applying && !current.error && initialized) view.form.requestSubmit()
  }
  async function refresh(initial = false) {
    try { showStatus(await request('status'), initial) }
    catch (error) {
      try { if (await loginReady()) { window.location.assign(state.normalUrl); return } } catch { /* 平台接续前登录入口可能尚未监听。 */ }
      if (state.applying) {
        view.status.textContent = '暂未收到完整初始化状态，正在继续核对，请勿重复提交。'
      } else if (!state.entering) view.message(error instanceof Error ? error.message : String(error))
    }
  }
  return { acceptNormalUrl, enterPlatform, refresh, stopPolling }
}

function bootstrapRepositoryActions(view: ReturnType<typeof bootstrapView>, state: BootstrapState, request: typeof bootstrapRequest, invalidate: () => void) {
  async function saveRepositories() {
    if (view.saveRepositories.disabled) return
    const input = { repositories: view.repositories(), revision: state.repositoryDraftRevision }
    state.savingRepositories = true
    invalidate()
    try {
      const saved = await request('repositories', input)
      state.repositoryDraftRevision = saved.repositoryDraftRevision
      state.savedRepositories = JSON.stringify(input.repositories)
      view.status.textContent = view.installation ? 'Git 仓库配置已保存，可以继续安装。' : 'Git 仓库配置已保存，可以继续检查并预览。'
    } catch (error) { view.message(error instanceof Error ? error.message : String(error)) }
    finally { state.savingRepositories = false; view.controls(state) }
  }
  async function confirmInstallation() {
    state.applying = true
    view.controls(state)
    view.message()
    try {
      await request('apply', { repositoryDraftRevision: state.repositoryDraftRevision })
      state.entering = true
      view.status.textContent = 'Git 仓库配置已确认。请查看终端中的安装进度。'
    } catch (error) { view.message(error instanceof Error ? error.message : String(error)) }
    finally { state.applying = false; view.controls(state) }
  }
  return { saveRepositories, confirmInstallation }
}

/** 首次启动页面独立于平台构建依赖；后端负责工作区与写入检查。 */
function bootstrapClient(view: ReturnType<typeof bootstrapView>, request: typeof bootstrapRequest, lifecycle: typeof bootstrapLifecycle,
  repositoryActions: typeof bootstrapRepositoryActions) {
  const state: BootstrapState = { plan: null, planRequest: '', checking: false, applying: false, entering: false, needsAccount: false, normalUrl: '/hep/' }
  function invalidate() {
    state.plan = null
    state.planRequest = ''
    view.get<HTMLElement>('plan').hidden = true
    view.message()
    view.controls(state)
  }
  const { acceptNormalUrl, enterPlatform, refresh, stopPolling } = lifecycle(view, state, request, invalidate)
  const { saveRepositories, confirmInstallation } = repositoryActions(view, state, request, invalidate)
  view.form.addEventListener('change', invalidate)
  view.form.addEventListener('input', invalidate)
  view.saveRepositories.addEventListener('click', saveRepositories)
  view.form.addEventListener('submit', async event => {
    event.preventDefault()
    if (view.installation || state.checking || state.applying || state.entering || state.savingRepositories) return
    const input = view.values()
    if (!input.root || input.action === 'clone' && !input.repositoryUrl) { view.message('请填写数据目录；克隆时还需填写 Git 地址。'); return }
    const requested = JSON.stringify(input)
    state.checking = true
    invalidate()
    view.status.textContent = '正在检查目录与初始化条件…'
    try {
      const result = await request('preview', input)
      if (requested !== JSON.stringify(view.values())) { view.message('填写内容已变化，请重新检查。'); return }
      if (result.repositoryDraftRevision !== state.repositoryDraftRevision) { view.message('Git 仓库配置已变化，请重新读取状态。'); return }
      state.plan = result; state.planRequest = requested; state.needsAccount = result.needsAccount === true
      acceptNormalUrl(result.normalUrl)
      view.renderPlan(result)
    } catch (error) { view.message(error instanceof Error ? error.message : String(error)); view.status.textContent = '检查失败，可以调整后重试。' }
    finally { state.checking = false; view.controls(state) }
  })
  view.apply.addEventListener('click', async () => {
    if (view.apply.disabled) return
    if (view.installation) {
      await confirmInstallation()
      return
    }
    if (!state.plan?.canApply) return
    const input = view.values()
    if (JSON.stringify(input) !== state.planRequest) { invalidate(); view.message('填写内容已变化，请重新检查。'); return }
    state.applying = true; view.controls(state); view.message(); view.progress.hidden = false
    view.status.textContent = '正在初始化工作区并准备平台，请保留此页面…'
    state.poll = setInterval(() => { void refresh() }, 1200)
    try {
      const result = await request('apply', { ...input, previewRevision: state.plan.revision })
      acceptNormalUrl(result.normalUrl)
      if (result.requiresReview) {
        state.applying = false
        stopPolling()
        view.useExisting(result.root)
        invalidate()
        await refresh()
        view.message('仓库已克隆到所选目录。检测到工作区扩展，请重新检查并预览实际扩展，确认后再准备平台。')
        return
      }
      enterPlatform()
    } catch (error) {
      invalidate()
      view.message(error instanceof Error ? error.message : String(error))
      await refresh(); view.controls(state)
    }
  })
  view.get<HTMLButtonElement>('refresh').addEventListener('click', () => { invalidate(); void refresh(true) })
  view.controls(state); void refresh(true)
}

function repositoryFields(prefix: string, title: string, urlLabel: string, hint: string) {
  return `<div class="subsection">
<label><input id="${prefix}-enabled" type="checkbox"> ${title}</label>
<div id="${prefix}-fields" hidden>
<label class="field"><span>${urlLabel}</span><input id="${prefix}-url" type="text" spellcheck="false" autocomplete="off"></label>
<label class="field"><span>远端基线分支</span><input id="${prefix}-base" type="text" spellcheck="false" autocomplete="off"></label>
<label class="field"><span>凭据引用（可选）</span><input id="${prefix}-credential" type="text" spellcheck="false" autocomplete="off"></label>
<p class="hint">${hint}</p></div></div>`
}

export function bootstrapHtml(installation = false): string {
  const hidden = installation ? ' hidden' : ''
  const heading = installation ? '设置离线安装的 Git 仓库' : '连接你的数据工作区'
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" type="image/svg+xml" href="${harnessIcon}"><title>初始化工作区 · ${DEFAULT_BRANDING.name}</title><style>
*{box-sizing:border-box}body{margin:0;background:#f5f7fb;color:#17233c;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}button,input{font:inherit}button{cursor:pointer}button:disabled{cursor:default;opacity:.5}[hidden]{display:none!important}main{max-width:1000px;padding:40px 28px 64px;margin:auto}.brand{display:flex;align-items:center;gap:12px;font-size:14px;font-weight:650;color:#364762}.logo{display:grid;place-items:center;width:38px;height:38px;border-radius:10px;background:#0075ca;color:white;font-weight:800;font-size:19px}.intro{margin:28px 0 24px}h1{font-size:29px;letter-spacing:-.5px;margin:0 0 8px}h2{font-size:18px;margin:0 0 14px}p{margin:6px 0}.muted,.hint{color:#65738c}.hint{font-size:13px}.card{background:white;border:1px solid #dfe5ee;border-radius:14px;padding:24px;margin-top:18px;box-shadow:0 3px 16px #15395804}.options{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}.option{display:flex;align-items:flex-start;gap:10px;border:1px solid #d9e0ea;padding:16px;border-radius:10px;cursor:pointer}.option:has(input:checked){border-color:#0075ca;background:#f1f8ff;box-shadow:0 0 0 1px #0075ca}.option input{margin:5px 0 0;accent-color:#0075ca}.option strong{display:block;font-size:15px}.option span span{display:block;font-size:13px;color:#65738c;margin-top:5px}.field{display:block;margin-top:18px}.field>span{display:block;font-weight:600;margin-bottom:7px}input[type=text],input[type=password],input[type=url]{display:block;width:100%;padding:10px 12px;border:1px solid #cbd5e3;border-radius:8px;color:#17233c;background:white}input:focus{outline:2px solid #79b8e8;outline-offset:1px}.path,code{overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:13px}.checks{list-style:none;padding:0;margin:10px 0}.checks li{display:flex;gap:10px;padding:5px 0;font-size:13px}.checks strong{color:#8e601d;min-width:130px}.checks [data-status=ok] strong{color:#22734d}.checks span{color:#65738c;overflow-wrap:anywhere}.actions{display:flex;align-items:center;gap:14px;margin-top:20px}.primary,.secondary{border-radius:8px;padding:10px 18px;font-weight:600}.primary{background:#0075ca;color:white;border:1px solid #0075ca}.primary:hover:not(:disabled){background:#0063ad}.secondary{background:white;color:#245c85;border:1px solid #bdcfdf}.error{padding:14px 18px;border:1px solid #efc3bd;background:#fff5f3;color:#9b352d;border-radius:10px;margin-top:18px;white-space:pre-wrap}.progress{color:#0066af;background:#eef7ff;border:1px solid #bbd9ef;padding:12px 16px;border-radius:10px;margin-top:18px}.progress:before{content:"";display:inline-block;width:9px;height:9px;border-radius:50%;background:#0075ca;margin-right:9px;animation:pulse 1.4s infinite}@keyframes pulse{50%{opacity:.25}}.footer{font-size:13px;color:#65738c;margin-top:20px}.subsection{border-top:1px solid #e7ecf2;padding-top:16px;margin-top:18px}.subsection h3{font-size:14px;margin:0 0 8px}ul{padding-left:20px}.notice{padding:12px 16px;background:#f5f8fc;border-radius:8px;margin-top:16px;font-size:13px;color:#52647d}@media(max-width:700px){main{padding:24px 16px}.card{padding:18px}.options,.checks li{display:block}.checks span{display:block}.actions{align-items:stretch;flex-direction:column}h1{font-size:25px}}@media(prefers-reduced-motion:reduce){.progress:before{animation:none}}
</style></head><body data-harness-bootstrap${installation ? ' data-installation-repositories' : ''}><main>
<div class="brand"><span class="logo" aria-hidden="true">H</span><span>${DEFAULT_BRANDING.name}</span></div>
<header class="intro"><h1>${heading}</h1><p class="muted">${installation ? '确认站点需要的 Git 地址。留空的仓库沿用离线包的来源。' : '平台程序已启动。准备独立的智能体资产与研究数据后，即可进入个人工作台。'}</p></header>
<section class="card" aria-label="当前工作区检查"><h2>${installation ? '离线安装目标' : '当前还需要准备'}</h2><p class="hint">数据目录：<code id="default-root">正在读取…</code></p><ul id="initial-checks" class="checks"></ul><button id="refresh" class="secondary" type="button">重新读取状态</button></section>
<form id="setup" novalidate><section class="card"><h2>${installation ? 'Git 仓库配置' : '1. 选择准备方式'}</h2><div class="options"${hidden}>
<label class="option"><input type="radio" name="action" value="existing" checked><span><strong>选择已有目录</strong><span>连接已存在的有效数据工作区。</span></span></label>
<label class="option"><input type="radio" name="action" value="clone"><span><strong>从 Git 克隆</strong><span>将数据仓库克隆到新目录。</span></span></label>
<label class="option"><input type="radio" name="action" value="new"><span><strong>创建空白工作区</strong><span>初始化目录，随后创建自己的智能体。</span></span></label></div>
<label class="field"${hidden}><span>数据目录</span><input id="root" type="text" spellcheck="false" autocomplete="off" required><p class="hint">填写服务器上的目录路径。检查失败可以重试，已有非空目录不会被覆盖。</p></label>
<label id="repository-field" class="field" hidden><span>Git 仓库地址</span><input id="repository" type="text" spellcheck="false" autocomplete="off"><p class="hint">私有 SSH 仓库需要服务器已具备 Git 访问权限。此处不收集 PAT 或其他访问凭据。</p></label>
${repositoryFields('business', '接入业务智能体仓库', '业务 Git 地址', '目标目录为 manager-workspace/business-agents。')}
${repositoryFields('business-plugin', '接入业务插件源码仓库', '业务插件 Git 地址', '目标目录为 manager-workspace/dsh-business-plugins。仅核对并接入源码。')}
<div class="actions"><button id="save-repositories" type="button" class="secondary" disabled>保存 Git 仓库配置</button><button id="preview" type="submit" class="secondary"${hidden}>检查并预览</button><span class="hint">${installation ? '修改配置文件后可重新读取状态。' : '先核对路径与将发生的写入。'}</span></div></section>
<section id="plan" class="card" hidden><h2>2. 确认初始化内容</h2><p class="path" id="planned-root"></p><pre class="path" id="business-preview" style="white-space:pre-wrap" hidden></pre><pre class="path" id="business-plugin-preview" style="white-space:pre-wrap" hidden></pre><ul id="plan-checks" class="checks"></ul><h3 class="hint">将执行</h3><ul id="changes"></ul><div id="extensions-section" class="subsection" hidden><h3>工作区扩展声明</h3><ul id="extensions"></ul></div><p class="notice">只准备本次确认的源码仓库和工作区声明的扩展。第三方服务由对应配置单独接入。</p></section>
<section id="account" class="card" hidden><h2>初始化平台账号</h2><p>在部署主机上分别为 <code>admin</code> 和 <code>superadmin</code> 设置密码。</p><p>运行 <code>dsh-deploy account-recover --username admin</code> 或 <code>dsh-deploy account-recover --username superadmin</code>。</p></section>
<div id="error" class="error" role="alert" hidden></div><div id="progress" class="progress" hidden>正在准备，请勿重复提交。</div>
<div class="actions"><button id="apply" type="button" class="primary" disabled>${installation ? '确认并继续安装' : '确认初始化并进入平台'}</button><span id="status" class="hint" role="status" aria-live="polite">正在读取状态…</span></div></form>
<p class="footer">${installation ? '注册开发者时需要连接所配置的 Git 服务。' : '数据工作区独立保存，平台程序可单独更新。初始化完成后自动进入平台登录页面。'}</p>
</main><script>
(${bootstrapClient.toString()})((${bootstrapView.toString()})(), ${bootstrapRequest.toString()}, ${bootstrapLifecycle.toString()}, ${bootstrapRepositoryActions.toString()});
</script></body></html>`
}
