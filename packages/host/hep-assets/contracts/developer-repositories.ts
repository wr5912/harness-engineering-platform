import { execFile } from 'node:child_process'
import { existsSync, readdirSync, rmdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { developerBranch, developerRepositoryIds, platformDeveloper, withDeveloperWorkspaceWrite,
  type DeveloperBinding, type DeveloperBranchPlan, type DeveloperRepositoryId, type ReserveDeveloperBranches } from '../../hep-context/contracts/platform-account-store.ts'
import { ensurePublicationParent } from '../../hep-context/contracts/migration-file.ts'
import { resolveWorkspaceLocation, userHome } from '../../hep-context/contracts/paths.ts'
import { workspaceDirectoryLayout } from '../../hep-context/contracts/directory-layout.ts'
import { hasPlatformInstallation, requireInstalledPlatformGeneration } from '../../hep-context/contracts/installed-workspace-identity.ts'
import { sameRepositorySource } from '../../hep-context/contracts/repository-remotes.ts'
import { requireDeclaredBusinessRepository, verifyBusinessPluginRevision, withBusinessCheckoutScratch } from './business-repository.ts'

const execute = promisify(execFile)
const commitPattern = /^[a-f0-9]{40}$/u
const personalRef = (branch: string) => 'refs/heads/' + branch
type GitHubIdentity = { id: number; login: string }
type GitHubRepository = { id: number; full_name: string; default_branch: string; archived: boolean; permissions?: { push: boolean; admin: boolean } }
type ClassicProtection = { requiresApprovingReviews: boolean; isAdminEnforced: boolean; bypassPullRequestAllowances?: { totalCount: number } }
type GitHubBranchRule = { type: string; ruleset_id: number; parameters?: { required_approving_review_count?: number } }
type GitHubRuleset = { enforcement: string; bypass_actors?: { bypass_mode: string }[] }
type Location = ReturnType<typeof requireDeclaredBusinessRepository>
type Remote = Location & { slug: string }

function githubRepositoryUrl(url: string) {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/iu.exec(url)
  if (!match || match[1]!.split('/').some(segment => segment === '..' || segment === '.')) {
    throw new Error('开发项目须登记有效的 GitHub 仓库地址')
  }
  const slug = match[1]!.toLowerCase()
  return { slug, url: `https://github.com/${slug}.git` }
}

function hostEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, HOME: userHome(), LANG: process.env.LANG,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
    HTTPS_PROXY: process.env.HTTPS_PROXY, NO_PROXY: process.env.NO_PROXY,
    GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  }
}

async function run(command: 'git' | 'gh', args: string[], signal: AbortSignal, cwd?: string) {
  signal.throwIfAborted()
  try {
    return (await execute(command, args, { cwd: cwd ?? '/', env: hostEnvironment(), timeout: 90_000,
      signal, maxBuffer: 1024 * 1024 })).stdout.trim()
  } catch {
    signal.throwIfAborted()
    throw new Error(command === 'gh' ? 'GitHub 操作失败，请核对本机 gh 登录、仓库权限和操作状态'
      : 'Git 操作失败，请核对工作树、分支和远端状态')
  }
}

function git(args: string[], signal: AbortSignal, cwd?: string) {
  return run('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
    '-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
    ...args,
  ], signal, cwd)
}

async function github<T>(args: string[], signal: AbortSignal) {
  return JSON.parse(await run('gh', ['api', '--hostname', 'github.com', ...args], signal)) as T
}

async function githubIdentity(signal: AbortSignal) {
  const user = await github<GitHubIdentity>(['user'], signal)
  if (!Number.isSafeInteger(user.id) || user.id <= 0 || !/^[a-z0-9][a-z0-9-]{0,38}$/iu.test(user.login)) {
    throw new Error('GitHub 未返回有效的个人身份')
  }
  return user
}

function location(root: string, id: DeveloperRepositoryId): Remote {
  const declared = requireDeclaredBusinessRepository(root, id)
  return { ...declared, ...githubRepositoryUrl(declared.url) }
}

async function githubProject(repo: Remote, signal: AbortSignal) {
  const project = await github<GitHubRepository>(['repos/' + repo.slug], signal)
  if (project.full_name.toLowerCase() !== repo.slug || !project.permissions?.push || project.archived || project.default_branch !== 'main') {
    throw new Error(`${repo.id} 须允许当前 GitHub 用户推送开发分支，并以 main 为默认分支`)
  }
  return { id: project.id, administrator: project.permissions.admin }
}

async function requireMainPullRequest(repo: Remote, administrator: boolean, signal: AbortSignal) {
  const [owner, name] = repo.slug.split('/')
  const classic = await github<{ data: { repository?: { ref?: { branchProtectionRule?: ClassicProtection } } } }>([
    'graphql', '-f', 'query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: "refs/heads/main") { branchProtectionRule { requiresApprovingReviews isAdminEnforced bypassPullRequestAllowances(first: 1) { totalCount } } } } }',
    '-f', 'owner=' + owner, '-f', 'name=' + name,
  ], signal)
  const protection = classic.data.repository?.ref?.branchProtectionRule
  if (protection?.requiresApprovingReviews && protection.isAdminEnforced && protection.bypassPullRequestAllowances?.totalCount === 0) return
  const rules = await github<GitHubBranchRule[][]>(['--paginate', '--slurp', 'repos/' + repo.slug + '/rules/branches/main'], signal)
  const reviewed = rules.flat().filter(rule => rule.type === 'pull_request' && (rule.parameters?.required_approving_review_count ?? 0) > 0)
  const ids = [...new Set(reviewed.map(rule => rule.ruleset_id))]
    .filter(id => Number.isSafeInteger(id) && id > 0)
  const effective = await Promise.all(ids.map(id => github<GitHubRuleset>(['repos/' + repo.slug + '/rulesets/' + id], signal)))
  if (effective.some(rule => {
    if (rule.enforcement !== 'active') return false
    if (Array.isArray(rule.bypass_actors)) return rule.bypass_actors.every(actor => actor.bypass_mode === 'pull_request')
    // 普通协作者读取 GitHub 已生效的规则。仓库管理员核对绕过名单，平台的推送命令只使用个人分支。
    return administrator === false && rule.bypass_actors === undefined
  })) return
  throw new Error(`${repo.id} 的 main 须启用需要评审的 Pull Request 合入规则。请由仓库管理员核对规则组及直接推送例外。`)
}

async function remoteCommit(repo: Remote, branch: string, signal: AbortSignal) {
  const row = await git(['ls-remote', '--refs', '--', repo.url, personalRef(branch)], signal)
  if (!row) return
  const [commit, ref, extra] = row.split(/\s+/u)
  if (!commitPattern.test(commit ?? '') || ref !== personalRef(branch) || extra) throw new Error('GitHub 分支没有唯一提交')
  return commit!
}

async function configuredOrigin(repo: Remote, signal: AbortSignal) {
  const top = await git(['rev-parse', '--show-toplevel'], signal, repo.target)
  if (top !== repo.target || resolveWorkspaceLocation(top) !== top) throw new Error(`${repo.id} 须使用登记目录中的独立 Git 工作树`)
  for (const options of [[], ['--push']]) {
    const url = await git(['remote', 'get-url', ...options, '--all', 'origin'], signal, repo.target)
    if (githubRepositoryUrl(url).slug !== repo.slug) throw new Error(`${repo.id} 的 origin 与已登记项目不同`)
  }
}

async function trackedCheckoutCommit(repo: Remote, branch: string, signal: AbortSignal) {
  await configuredOrigin(repo, signal)
  const ref = personalRef(branch)
  const result = await git(['for-each-ref', '--format=%(HEAD) %(refname) %(objectname) %(upstream)', ref], signal, repo.target)
  const [checkedOut, localRef, commit, upstream] = result.split(' ')
  if (checkedOut === '*' && localRef === ref && commit && upstream === 'refs/remotes/origin/' + branch) return commit
}

async function requireTracking(repo: Remote, branch: string, signal: AbortSignal) {
  const commit = await trackedCheckoutCommit(repo, branch, signal)
  if (!commit) throw new Error(`${repo.id} 须检出 ${branch} 并跟踪 origin/${branch}`)
  return commit
}

async function clean(repo: Remote, signal: AbortSignal) {
  if (await git(['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'], signal, repo.target)) {
    throw new Error(`${repo.id} 有未提交内容，请先处理后再切换或同步分支`)
  }
  for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply']) {
    const gitPath = await git(['rev-parse', '--path-format=absolute', '--git-path', marker], signal, repo.target)
    if (existsSync(gitPath)) throw new Error(`${repo.id} 有尚未结束的 Git 操作`)
  }
}

function fetchBranch(repo: Remote, branch: string, signal: AbortSignal, unshallow = false) {
  return git(['fetch', '--no-tags', '--no-recurse-submodules', ...(unshallow ? ['--unshallow'] : []), '--',
    repo.url, `+${personalRef(branch)}:refs/remotes/origin/${branch}`], signal, repo.target)
}

function author(user: GitHubIdentity) {
  return { name: user.login, email: `${user.id}+${user.login}@users.noreply.github.com` }
}

async function confirmPublishedCheckout(repo: Remote, branch: string, signal: AbortSignal) {
  const unpublished = (upstream: string) => git(['rev-list', '-1', 'HEAD', '--not', 'origin/' + upstream], signal, repo.target)
  if (!await unpublished(branch)) return
  await fetchBranch(repo, 'main', signal)
  if (await unpublished('main')) throw new Error(`${repo.id} 当前分支包含远端 main 和个人分支都没有的提交，请先保全本地成果`)
}

function preservedInstallationCommit(dataRoot: string, repo: Remote, head: string) {
  if (repo.id !== 'business-agents') return
  const program = join(repo.owner, workspaceDirectoryLayout(repo.owner).repositories.program)
  if (!hasPlatformInstallation(program)) return
  const snapshot = requireInstalledPlatformGeneration(program, dataRoot).businessSource
  if (snapshot?.commit === head && !sameRepositorySource(snapshot.origin, repo.url)) return snapshot.commit
}

async function localEnrollmentBranch(repo: Remote, branch: string, expected: string, signal: AbortSignal) {
  const head = await git(['for-each-ref', '--format=%(objectname)', personalRef(branch)], signal, repo.target)
  if (head && head !== expected) throw new Error(`${repo.id} 的本地 ${branch} 与远端登记提交不同，请保全本机成果后重试`)
  return Boolean(head)
}

async function verifyEnrollmentCheckout(dataRoot: string, repo: Remote, branch: string, expected: string, remoteBase: string, signal: AbortSignal) {
  if (!existsSync(repo.target) || !readdirSync(repo.target).length) return
  await configuredOrigin(repo, signal)
  const local = await localEnrollmentBranch(repo, branch, expected, signal)
  if (local && await git(['branch', '--show-current'], signal, repo.target) === branch) return
  await clean(repo, signal)
  const head = await git(['rev-parse', 'HEAD'], signal, repo.target)
  const installationCommit = preservedInstallationCommit(dataRoot, repo, head)
  if (installationCommit) return installationCommit
  const shallow = await git(['rev-parse', '--is-shallow-repository'], signal, repo.target)
  await fetchBranch(repo, remoteBase, signal, shallow === 'true')
  await confirmPublishedCheckout(repo, remoteBase, signal)
}

async function switchEnrollmentCheckout(repo: Remote, branch: string, expected: string, signal: AbortSignal, installationCommit?: string) {
  await clean(repo, signal)
  const unshallow = !installationCommit && await git(['rev-parse', '--is-shallow-repository'], signal, repo.target) === 'true'
  await fetchBranch(repo, branch, signal, unshallow)
  const head = await git(['rev-parse', 'HEAD'], signal, repo.target)
  if (installationCommit && head === installationCommit) {
    await git(['update-ref', 'refs/hep/installation/' + installationCommit, installationCommit], signal, repo.target)
  } else await confirmPublishedCheckout(repo, branch, signal)
  const local = await localEnrollmentBranch(repo, branch, expected, signal)
  if (!local) {
    await git(['switch', '--no-overwrite-ignore', '--track', 'origin/' + branch], signal, repo.target)
    return
  }
  await git(['switch', '--no-overwrite-ignore', branch], signal, repo.target)
  await git(['branch', '--set-upstream-to=origin/' + branch, branch], signal, repo.target)
}

async function enrollCheckout(dataRoot: string, repo: Remote, branch: string, expected: string, user: GitHubIdentity, signal: AbortSignal,
  installationCommit?: string) {
  if (resolveWorkspaceLocation(repo.target) !== repo.target) throw new Error('业务工作树须使用实体路径')
  if (!existsSync(repo.target) || !readdirSync(repo.target).length) {
    await withBusinessCheckoutScratch(dataRoot, repo.target, async staged => {
      await git(['clone', '--no-tags', '--branch', branch, '--', repo.url, staged], signal)
      if (repo.id === 'dsh-business-plugins') await verifyBusinessPluginRevision(staged)
      signal.throwIfAborted()
      ensurePublicationParent(repo.target, repo.owner)
      if (existsSync(repo.target)) rmdirSync(repo.target)
      renameSync(staged, repo.target)
    })
  } else {
    await configuredOrigin(repo, signal)
    const current = await git(['branch', '--show-current'], signal, repo.target)
    if (current !== branch) await switchEnrollmentCheckout(repo, branch, expected, signal, installationCommit)
  }
  await requireTracking(repo, branch, signal)
  const identity = author(user)
  await git(['config', '--local', 'user.name', identity.name], signal, repo.target)
  await git(['config', '--local', 'user.email', identity.email], signal, repo.target)
}

export async function provisionDeveloperRepositories(root: string, username: string,
  invitation: { githubLogin: string; adoptExisting?: true }, reserve: ReserveDeveloperBranches,
  signal: AbortSignal) {
  const branch = developerBranch(username)
  const user = await githubIdentity(signal)
  if (user.login.toLowerCase() !== invitation.githubLogin.toLowerCase()) {
    throw new Error('本机 gh 登录身份与邀请登记的 GitHub 账号不同')
  }
  const repositories = developerRepositoryIds.map(id => location(root, id))
  const verifySources = () => {
    for (const repo of repositories) {
      const current = location(root, repo.id)
      if (current.slug !== repo.slug || current.target !== repo.target || current.owner !== repo.owner) {
        throw new Error(`${repo.id} 在注册期间业务仓 Git 来源或目录已变化，请核对配置后重试`)
      }
    }
  }
  const plans = await Promise.all(repositories.map(async repo => {
    const [project, base, existing] = await Promise.all([githubProject(repo, signal),
      github<{ commit: { sha: string } }>(['repos/' + repo.slug + '/branches/main'], signal),
      remoteCommit(repo, branch, signal)])
    await requireMainPullRequest(repo, project.administrator, signal)
    if (!commitPattern.test(base.commit.sha)) throw new Error(`${repo.id} 的 main 未返回有效提交`)
    const installationCommit = await verifyEnrollmentCheckout(root, repo, branch, existing ?? base.commit.sha, existing ? branch : 'main', signal)
    return { repo, project: project.id, base: base.commit.sha, existing, installationCommit }
  }))
  verifySources()
  const binding: DeveloperBinding = { githubUserId: user.id,
    repositoryIds: Object.fromEntries(plans.map(({ repo, project }) => [repo.id, project])) as DeveloperBinding['repositoryIds'] }
  const { heads, confirm } = reserve(binding, Object.fromEntries(plans.map(({ repo, base, existing }) =>
    [repo.id, { base, existing }])) as DeveloperBranchPlan)
  for (const { repo, existing, installationCommit } of plans) {
    verifySources()
    const expected = heads[repo.id]
    if (!existing) {
      await createPersonalBranch(repo, branch, expected, confirm, signal)
      verifySources()
    }
    await enrollCheckout(root, repo, branch, expected, user, signal, installationCommit)
  }
  for (const { repo } of plans) {
    if (await remoteCommit(repo, branch, signal) !== heads[repo.id]) throw new Error(`${repo.id} 的个人分支未通过远端回读`)
  }
  await Promise.all(plans.map(({ repo }) => confirmEnrolledCheckout(repo, branch, heads[repo.id], signal)))
  verifySources()
  return binding
}

async function confirmEnrolledCheckout(repo: Remote, branch: string, expected: string, signal: AbortSignal) {
  if (await trackedCheckoutCommit(repo, branch, signal) !== expected) {
    throw new Error(`${repo.id} 当前检出的个人分支、上游或提交在注册期间已变化`)
  }
}

async function createPersonalBranch(repo: Remote, branch: string, commit: string,
  confirm: ReturnType<ReserveDeveloperBranches>['confirm'], signal: AbortSignal) {
  const ref = personalRef(branch)
  const created = await github<{ ref: string; object: { sha: string } }>(['--method', 'POST', 'repos/' + repo.slug + '/git/refs',
    '-f', 'ref=' + ref, '-f', 'sha=' + commit], signal)
  if (created.ref !== ref || created.object?.sha !== commit || await remoteCommit(repo, branch, signal) !== commit) {
    throw new Error(`${repo.id} 的个人分支未通过创建回读`)
  }
  confirm(repo.id, commit)
}

type DeveloperRepositoryInput = { message?: string; paths?: string[] }

export function developerRepositoryCommand(root: string, subject: string, id: DeveloperRepositoryId, action: string,
  input: DeveloperRepositoryInput, signal: AbortSignal) {
  const execute = () => executeDeveloperRepositoryCommand(root, subject, id, action, input, signal)
  return action === 'status' ? execute() : withDeveloperWorkspaceWrite(root, execute)
}

async function executeDeveloperRepositoryCommand(root: string, subject: string, id: DeveloperRepositoryId, action: string,
  input: DeveloperRepositoryInput, signal: AbortSignal) {
  const account = platformDeveloper(root, subject)
  if (!account) throw new Error('该操作需要已绑定个人分支的开发者')
  const repo = location(root, id)
  const branch = account.branch
  const [user, project, head] = await Promise.all([githubIdentity(signal), githubProject(repo, signal), requireTracking(repo, branch, signal)])
  if (user.id !== account.binding.githubUserId || project.id !== account.binding.repositoryIds[id]) {
    throw new Error('本机 GitHub 登录或当前远端已偏离开发者绑定')
  }
  const inRepo = (args: string[]) => git(args, signal, repo.target)
  const requireUnchangedCheckout = async () => {
    if (await requireTracking(repo, branch, signal) !== head) throw new Error(`${repo.id} 的 ${branch} 本地提交已变化，请刷新后重试`)
  }
  const identity = ['-c', 'user.name=' + author(user).name, '-c', 'user.email=' + author(user).email]
  switch (action) {
    case 'status':
      return { branch, commit: head, summary: await inRepo(['--no-optional-locks', 'status', '--short']), project: repo.slug }
    case 'pull':
    case 'sync-main': {
      const remoteBranch = action === 'pull' ? branch : 'main'
      await clean(repo, signal)
      await fetchBranch(repo, remoteBranch, signal)
      await clean(repo, signal)
      await requireUnchangedCheckout()
      const merge = action === 'pull' ? ['merge', '--ff-only'] : [...identity, 'merge', '--no-edit']
      return { commit: await inRepo([...merge, '--no-overwrite-ignore', 'origin/' + remoteBranch]) }
    }
    case 'commit': {
      if (!input.message?.trim() || input.message.length > 4000 || !input.paths?.length || input.paths.length > 100
        || input.paths.some(path => !path || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')
          || /[\u0000-\u001f\u007f]/u.test(path))) throw new Error('请选择提交的文件并填写提交说明')
      await requireUnchangedCheckout()
      await inRepo(['--literal-pathspecs', 'add', '--', ...input.paths])
      await requireUnchangedCheckout()
      return { commit: await inRepo([...identity, '--literal-pathspecs', 'commit', '--only', '-m', input.message, '--', ...input.paths]) }
    }
    case 'push':
      await inRepo(['push', '--porcelain', '--', repo.url, `${personalRef(branch)}:${personalRef(branch)}`])
      return { commit: await remoteCommit(repo, branch, signal) }
    case 'pr': {
      await requireMainPullRequest(repo, project.administrator, signal)
      const url = await run('gh', ['pr', 'create', '--repo', repo.slug, '--base', 'main', '--head', branch, '--fill'], signal, repo.target)
      const expected = new RegExp('^https://github\\.com/' + repo.slug.replaceAll('.', '\\.') + '/pull/[0-9]+$', 'iu')
      if (!expected.test(url)) throw new Error('未取得当前项目的 PR 地址，请在 GitHub 查看')
      return { url }
    }
    default: throw new Error('未知的开发仓操作')
  }
}
