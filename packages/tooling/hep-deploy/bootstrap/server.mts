import { workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { writePlatformServiceRecord } from '../../../host/hep-context/contracts/platform-entry.ts'
import { requirePlatformLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { extensionDigest, initializeWorkspace, inspectWorkspace, previewWorkspace, rememberWorkspace, type SetupRequest } from './workspace.ts'
import { readBootstrapRepositoryDraft, readInstallationRepositoryDraft, retireBootstrapRepositoryDraft, saveBootstrapRepositoryDraft } from './repository-draft.ts'
import { managedState } from '../platform-lifecycle.mts'
import { installedToolBin } from '../bundle-layout.mts'
import { lockSourceWorkspaceLayout, sourceWorkspaceRoot } from '../workspace-layout-lock.mts'
import { sourceBootstrapServicePath, sourceDataRoot } from './source-layout.mts'

const execute = promisify(execFile)
const base = '/hep/'
export type BootstrapOptions = { root: string; host: string; port: number; token: string; resultFile: string; programRoot: string;
  prepare?: (root: string) => Promise<void>; installationRepositories?: boolean }

export function handoffService(from: string, to: string, programRoot: string) {
  if (resolve(from) === resolve(to)) return
  const state = managedState(from, programRoot)
  if (!state || state.pid !== process.ppid) return
  const target = managedState(to, programRoot)
  if (target && (target.pid !== state.pid || target.birth !== state.birth)) {
    throw new Error('选定数据工作区已有运行中的平台，请先停止后重试')
  }
  const directory = workspaceLocalPath(to, 'platform-service')
  mkdirSync(directory, { recursive: true })
  const destination = join(directory, 'state.json')
  writePlatformServiceRecord(to, destination, { ...state, dataRoot: resolve(to) })
  rmSync(workspaceLocalPath(from, 'platform-service/state.json'))
  const env = join(programRoot, installedToolBin, 'hep-env.sh')
  if (existsSync(env)) {
    const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'"
    const previous = `export HARNESS_ASSET_ROOT=\${HARNESS_ASSET_ROOT:-${quote(from)}}`
    writeFileSync(env, readFileSync(env, 'utf8').replace(previous, `export HARNESS_ASSET_ROOT=\${HARNESS_ASSET_ROOT:-${quote(to)}}`))
  }
}

async function requestBody(req: IncomingMessage): Promise<unknown> {
  let body = ''
  for await (const chunk of req) {
    body += chunk.toString()
    if (Buffer.byteLength(body) > 16_384) throw new Error('初始化请求过长')
  }
  try { return JSON.parse(body) } catch { throw new Error('初始化请求必须是 JSON 对象') }
}

type BootstrapContext = {
  options: BootstrapOptions
  sourceProgram?: string
  sourceWorkspace?: string
  root: string
  phase: 'idle' | 'applying' | 'ready'
  error?: string
  exchangeToken?: string
  session: string
  prepare: (root: string) => Promise<void>
}

async function preparePlatform(programRoot: string, assetRoot: string) {
  try {
    await execute(join(programRoot, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), ['prepare', ...(process.env.HEP_OFFLINE === '1' ? ['--offline'] : [])], {
      cwd: programRoot, env: { ...process.env, HEP_DATA_ROOT: assetRoot, HARNESS_ASSET_ROOT: assetRoot },
      timeout: 300_000, maxBuffer: 2 * 1024 * 1024,
    })
  } catch (failure) {
    const message = String((failure as { stderr?: string }).stderr || '')
    const detail = message.split('\n').find(line => line.startsWith('dsh-platform:'))
    // 只接收受信启动器的结构化错误行，不回传构建进程原始日志或 Git 输出。
    throw new Error(detail && !/(?:password|token|secret|api.?key|sk-)/i.test(detail) ? detail : '平台 prepare 失败；请检查全局 DSH、pnpm 和工作区声明的扩展后重试')
  }
}

function reply(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

async function serveBootstrapPage(context: BootstrapContext, method: string | undefined, url: URL, res: ServerResponse) {
  if (url.pathname === '/' || url.pathname === '/hep') {
    res.writeHead(302, { location: base })
    res.end()
    return true
  }
  if (url.pathname !== base) return false
  if (context.exchangeToken && url.searchParams.get('bootstrap') === context.exchangeToken) {
    context.exchangeToken = undefined
    res.writeHead(303, { location: base, 'set-cookie': `harness_bootstrap=${context.session}; Path=/hep/; HttpOnly; SameSite=Strict` })
    res.end()
    return true
  }
  if (method !== 'GET') return false
  const { bootstrapHtml } = await import('./client.ts')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff' })
  res.end(bootstrapHtml(context.options.installationRepositories))
  return true
}

function bootstrapOwner(sourceProgram: string | undefined, serviceRoot: string, target: string) {
  if (!sourceProgram) return
  const owner = managedState(serviceRoot, sourceProgram) ?? managedState(target, sourceProgram)
  if (owner?.pid !== process.ppid || owner.bootstrapTarget !== resolve(target)) {
    throw new Error('首次引导进程或目标数据仓已变化，请重新启动引导')
  }
  return owner
}

function respondAndHandoff(server: Server, res: ServerResponse, result: unknown) {
  // 回执写完后释放端口，由同一父进程用选定数据根接续正常平台。
  let closing = false
  const handoff = () => {
    if (closing) return
    closing = true
    server.close()
    server.closeIdleConnections()
  }
  if (res.destroyed) {
    handoff()
    return
  }
  res.once('finish', handoff)
  res.once('close', handoff)
  reply(res, 200, result)
}

function lockBootstrapLayout(context: BootstrapContext) {
  if (context.sourceWorkspace) return lockSourceWorkspaceLayout(context.sourceWorkspace, 'use')
}

function finishInstallationRepositories(context: BootstrapContext, path: string, body: unknown, server: Server, res: ServerResponse) {
  if (path !== base + 'bootstrap/apply') return reply(res, 404, { error: '首次安装仅配置 Git 地址' })
  if (context.phase !== 'idle') return reply(res, 409, { error: '已提交安装配置' })
  const expected = (body as { repositoryDraftRevision?: unknown } | null)?.repositoryDraftRevision
  const { revision } = readInstallationRepositoryDraft()
  if (revision !== expected) return reply(res, 409, { error: 'Git 仓库配置已变化，请重新读取状态后确认' })
  writeFileSync(context.options.resultFile, JSON.stringify({ root: context.root, repositoryDraftRevision: revision }) + '\n',
    { mode: 0o600, flag: 'wx' })
  context.phase = 'ready'
  respondAndHandoff(server, res, { ok: true })
}

async function serveApply(context: BootstrapContext, input: SetupRequest, server: Server, res: ServerResponse) {
  if (context.phase !== 'idle') return reply(res, 409, { error: '初始化正在进行，请等待当前操作完成' })
  const unlock = lockBootstrapLayout(context)
  context.phase = 'applying'
  context.error = undefined
  try {
    const { options, prepare, sourceProgram } = context
    const plan = await previewWorkspace(input, sourceProgram)
    if (input.previewRevision !== plan.revision) throw new Error('初始化内容已变化或尚未预览，请重新预览后执行')
    const owner = bootstrapOwner(sourceProgram, options.root, input.root)
    const root = await initializeWorkspace(input, plan.revision, sourceProgram, owner)
    context.root = root
    if (sourceProgram) handoffService(options.root, root, sourceProgram)
    const { extensions, normalUrl } = await inspectWorkspace(root)
    const { businessRepository, businessPluginRepository } = plan
    if (input.action === 'clone' && extensions.length) {
      context.phase = 'idle'
      return reply(res, 200, { ok: false, requiresReview: true, root, extensions, normalUrl, businessRepository, businessPluginRepository })
    }
    if (extensionDigest(root, extensions) !== plan.extensionsDigest) throw new Error('扩展源码在预览后变化，请重新预览后装载')
    if (sourceProgram) requirePlatformLayout(sourceProgram, root)
    await prepare(root)
    handoffService(options.root, root, options.programRoot)
    rememberWorkspace(root)
    writeFileSync(options.resultFile, JSON.stringify({ root }) + '\n', { mode: 0o600, flag: 'wx' })
    try { retireBootstrapRepositoryDraft(plan.repositoryDraftRevision) }
    catch { console.warn('首次初始化已完成，Git 仓库草稿无法清理，请检查其文件权限。') }
    context.phase = 'ready'
    respondAndHandoff(server, res, { ok: true, root, normalUrl, businessRepository, businessPluginRepository })
  } catch (failure) {
    context.phase = 'idle'
    context.error = failure instanceof Error ? failure.message : '初始化失败，请检查输入后重试'
    reply(res, 400, { error: context.error })
  } finally { unlock?.() }
}

async function serveBootstrapApi(context: BootstrapContext, path: string, req: IncomingMessage, res: ServerResponse, server: Server) {
  if (!path.startsWith(base + 'bootstrap/')) return reply(res, 404, { error: '初始化入口不存在' })
  if (!(req.headers.cookie || '').split(';').map(v => v.trim()).includes(`harness_bootstrap=${context.session}`)) {
    return reply(res, 401, { error: '请使用启动器提供的一次性初始化链接' })
  }
  if (path === base + 'bootstrap/status' && req.method === 'GET') {
    const current = context.options.installationRepositories ? { root: context.root } : await inspectWorkspace(context.root)
    const draft = readBootstrapRepositoryDraft()
    return reply(res, 200, { ...current, ...draft.repositories, repositoryDraftRevision: draft.revision, phase: context.phase, error: context.error })
  }
  if (req.method !== 'POST' || req.headers.origin !== `http://${req.headers.host}`) {
    return reply(res, 403, { error: '请从初始化页面发起操作' })
  }
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return reply(res, 415, { error: '请使用 JSON 请求' })
  const body = await requestBody(req)
  if (path === base + 'bootstrap/repositories') {
    if (context.phase !== 'idle') return reply(res, 409, { error: '请等待当前初始化完成' })
    return reply(res, 200, { repositoryDraftRevision: saveBootstrapRepositoryDraft(body).revision })
  }
  if (context.options.installationRepositories) return finishInstallationRepositories(context, path, body, server, res)
  const input = body as SetupRequest
  if (path === base + 'bootstrap/preview') {
    const unlock = lockBootstrapLayout(context)
    try { return reply(res, 200, await previewWorkspace(input, context.sourceProgram)) }
    finally { unlock?.() }
  }
  if (path === base + 'bootstrap/apply') return await serveApply(context, input, server, res)
  return reply(res, 404, { error: '初始化入口不存在' })
}

export async function createBootstrapServer(options: BootstrapOptions) {
  const sourceRoot = !options.installationRepositories && options.root === sourceBootstrapServicePath(options.programRoot)
    ? sourceDataRoot(options.programRoot) : undefined
  const sourceProgram = sourceRoot ? options.programRoot : undefined
  const context: BootstrapContext = {
    options, sourceProgram, sourceWorkspace: sourceProgram ? sourceWorkspaceRoot(sourceProgram) : undefined,
    root: sourceRoot ?? options.root, phase: 'idle', exchangeToken: options.token, session: randomBytes(32).toString('base64url'),
    prepare: options.prepare ?? (root => preparePlatform(options.programRoot, root)),
  }
  const server = createServer(async (req, res) => {
    res.setHeader('x-harness-bootstrap', '1')
    res.setHeader('cache-control', 'no-store')
    res.setHeader('referrer-policy', 'no-referrer')
    try {
      const url = new URL(req.url || '/', 'http://bootstrap.local')
      if (!await serveBootstrapPage(context, req.method, url, res)) await serveBootstrapApi(context, url.pathname, req, res, server)
    } catch (failure) { reply(res, 400, { error: failure instanceof Error ? failure.message : '初始化请求失败' }) }
  })
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(options.port, options.host, () => { server.off('error', fail); ok() }) })
  const address = server.address()
  const url = `http://${options.host}:${typeof address === 'object' && address ? address.port : options.port}${base}`
  return { server, url, close: () => new Promise<void>(done => { server.close(() => done()); server.closeIdleConnections() }) }
}
