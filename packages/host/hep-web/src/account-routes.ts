import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { sameBrowserOrigin } from './browser-origin.ts'
import type { PlatformAuditEvent } from '@harness-engineering-platform/hep-context/platform-web'
import { provisionDeveloperRepositories } from '@harness-engineering-platform/hep-assets/developer-repositories'
import { activatePlatformDeveloper, changePlatformPassword, issuePlatformAccountCode, PlatformAccountPermissionError, platformAccountCodePurpose,
  platformPasswordMinLength, redeemPlatformAccountCode, validatePlatformMemberUsername } from '@harness-engineering-platform/hep-context/platform-account-store'
import type { Authentication } from './auth.ts'

const roles = { admin: '管理员', superadmin: '超级管理员', member: '普通成员', developer: '智能体开发者' }
type ReadForm = (request: IncomingMessage) => Promise<string>
type RecordAudit = (event: PlatformAuditEvent) => Promise<void>
type AccountSession = NonNullable<ReturnType<Authentication['accountSessionOf']>>
type Account = AccountSession['account']

class AccountSessionExpired extends Error {}

function html(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function show(res: ServerResponse, status: number, title: string, content: string) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" })
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${html(title)}</title><style>body{font:16px system-ui;color:CanvasText;background:Canvas;margin:0}
    main{max-width:540px;margin:5vh auto;padding:24px}form{display:grid;gap:12px;margin-block:24px}label{display:grid;gap:5px}
    input,button{font:inherit;padding:8px}code{overflow-wrap:anywhere}nav{display:flex;gap:18px}</style>
    <main><h1>${html(title)}</h1>${content}</main></html>`)
}

function showFormError(res: ServerResponse, title: string, page: (notice: string) => string, error: unknown) {
  if (error instanceof AccountSessionExpired) { res.writeHead(401).end(); return }
  const status = error instanceof PlatformAccountPermissionError ? 403 : 400
  const message = error instanceof Error ? error.message : '账号操作失败'
  show(res, status, title, page(`<p role="alert">${html(message)}</p>`))
}

function passwordFields() {
  return `<label>新密码<input type="password" name="newPassword" autocomplete="new-password" minlength="${platformPasswordMinLength}" required></label>
    <label>再次输入新密码<input type="password" name="confirmation" autocomplete="new-password" minlength="${platformPasswordMinLength}" required></label>`
}

function accountPage(ctx: Context, account: Account, notice = '') {
  const path = ctx.webServer.publicPath('/account')
  const action = (name: string) => `<input type="hidden" name="action" value="${name}">`
  return `<p>${html(account.username)} · ${roles[account.role as keyof typeof roles]}</p>${notice}
    <form method="post" action="${html(path)}">${action('change')}
      <label>当前密码<input type="password" name="currentPassword" autocomplete="current-password" required></label>
      ${passwordFields()}<button type="submit">更改密码</button>
    </form>
    ${account.role === 'admin' ? `
      <form method="post" action="${html(path)}">${action('issue')}
        <label>平台用户名<input name="username" autocomplete="off" required></label>
        <label>用途<select name="purpose"><option value="invite">邀请智能体开发者</option><option value="reset">重置用户密码</option></select></label>
        <label>开发者 GitHub 用户名（邀请时填写）<input name="githubLogin" autocomplete="off" maxlength="39"></label>
        <label><span><input type="checkbox" name="adoptExisting" value="yes"> 已核实本人在两个仓库的同名远端分支，可接回既有成果</span></label>
        <button type="submit">生成一次性凭据</button>
      </form>` : ''}
    <nav><a href="${html(ctx.webServer.publicPath('/'))}">返回平台</a></nav>`
}

function redemptionPage(ctx: Context, notice = '') {
  return `${notice}<p>新开发者须先在本机用 <code>gh auth login</code> 登录受邀的 GitHub 账号。两个业务仓的个人分支绑定后，平台账号才会激活。</p><form method="post" action="${html(ctx.webServer.publicPath('/account/redeem'))}">
    <label>用户名<input name="username" autocomplete="username" required></label>
    <label>邀请或重置凭据<input name="code" type="password" autocomplete="off" required></label>
    ${passwordFields()}<button type="submit">保存密码</button></form>
    <a href="${html(ctx.webServer.publicPath('/login'))}">返回登录</a>`
}

function field(form: URLSearchParams, name: string) {
  const values = form.getAll(name)
  if (values.length !== 1 || !values[0]) throw new Error('请填写完整的账号操作信息')
  return values[0]
}

function newPassword(form: URLSearchParams) {
  const value = field(form, 'newPassword')
  if (value !== field(form, 'confirmation')) throw new Error('两次输入的新密码不同')
  return value
}

async function accountAudit<T>(audit: RecordAudit, actor: string, target: string, action: string, operation: () => T) {
  const write = (outcome: string) => audit({ actor, action, outcome, objectKind: 'platform-account', objectId: target })
  await write('requested')
  let result
  try { result = await operation() }
  catch (error) {
    await write('rejected')
    throw error
  }
  await write('completed')
  return result
}

function signedOut(ctx: Context, auth: Authentication, req: IncomingMessage, res: ServerResponse) {
  res.writeHead(303, { location: ctx.webServer.publicPath('/login'), 'cache-control': 'no-store',
    'set-cookie': [auth.cookieHeader(req, '', 0), auth.cookieHeader(req, '', 0, 'harness_platform_session')] })
  res.end()
}

async function submitAccount(ctx: Context, root: string, auth: Authentication, req: IncomingMessage,
  res: ServerResponse, { account, digest }: AccountSession, form: URLSearchParams, audit: RecordAudit) {
  const write = <T>(target: string, action: string, operation: () => T) =>
    accountAudit(audit, account.subject, target, action, () => {
      if (auth.accountSessionOf(req)?.digest !== digest) throw new AccountSessionExpired('登录已失效，请重新登录')
      return operation()
    })
  const action = field(form, 'action')
  if (action === 'change') {
    const current = field(form, 'currentPassword'), next = newPassword(form)
    try {
      await write(account.username, 'account/password-change', () =>
        changePlatformPassword(root, account.username, current, next))
    } finally { await auth.refreshAccounts() }
    return signedOut(ctx, auth, req, res)
  }
  if (action !== 'issue') { res.writeHead(403).end(); return }
  const username = field(form, 'username'), purpose = field(form, 'purpose')
  if (purpose !== 'invite' && purpose !== 'reset') throw new Error('该凭据用途无效')
  validatePlatformMemberUsername(username)
  const invitation = purpose === 'invite' ? { githubLogin: field(form, 'githubLogin').trim(),
    ...(form.get('adoptExisting') === 'yes' && { adoptExisting: true as const }) } : undefined
  const receipt = await write(username, `account/${purpose}-issue`, () =>
    issuePlatformAccountCode(root, account.username, username, purpose, invitation))
  const redeem = html(ctx.webServer.publicPath('/account/redeem'))
  show(res, 200, '账号设置', accountPage(ctx, account,
    `<p role="status">请将一次性凭据交给 ${html(username)}，由本人在<a href="${redeem}">设置密码页面</a>使用。</p>
       <p><code>${html(receipt.secret)}</code></p><p>有效期至 ${new Date(receipt.expires).toISOString()}</p>`))
}

async function submitRedemption(ctx: Context, root: string, auth: Authentication,
  req: IncomingMessage, res: ServerResponse, form: URLSearchParams, audit: RecordAudit) {
  const username = field(form, 'username'), code = field(form, 'code'), next = newPassword(form)
  const purpose = platformAccountCodePurpose(root, username, code)
  if (!purpose) throw new Error('邀请或重置凭据无效')
  try {
    await accountAudit(audit, `platform-account:${username}`, username, `account/${purpose}-redeem`, async () => {
      if (purpose === 'reset') return redeemPlatformAccountCode(root, username, code, next)
      const active = new AbortController()
      const disconnect = () => active.abort()
      res.once('close', disconnect)
      try {
        await activatePlatformDeveloper(root, username, code, next, (invitation, reserve) =>
          provisionDeveloperRepositories(root, username, invitation, reserve, active.signal))
        return { purpose }
      } finally { res.off('close', disconnect) }
    })
  } finally { await auth.refreshAccounts() }
  signedOut(ctx, auth, req, res)
}

export function registerAccountRoutes(ctx: Context, root: string, auth: Authentication, readForm: ReadForm, audit: RecordAudit) {
  for (const path of ['/account', '/account/redeem']) {
    const redemption = path.endsWith('/redeem')
    const title = redemption ? '接受邀请或重置密码' : '账号设置'
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, auth: 'anonymous', async handler(req, res) {
      if (!auth.ready()) { res.writeHead(503).end(); return }
      if (auth.fence(req)) { res.writeHead(403).end(); return }
      const session = auth.accountSessionOf(req)
      if (!redemption && !session) { res.writeHead(401).end(); return }
      const page = (notice?: string) => redemption ? redemptionPage(ctx, notice) : accountPage(ctx, session!.account, notice)
      if (req.method === 'GET') return show(res, 200, title, page())
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'GET, POST' }).end(); return }
      if (!sameBrowserOrigin(req, auth.authority(req))) { res.writeHead(403).end(); return }
      if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') { res.writeHead(415).end(); return }
      try {
        const form = new URLSearchParams(await readForm(req))
        if (redemption) return await submitRedemption(ctx, root, auth, req, res, form, audit)
        return await submitAccount(ctx, root, auth, req, res, session!, form, audit)
      } catch (error) {
        showFormError(res, title, page, error)
      }
    } }))
  }
}
