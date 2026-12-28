import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { workspaceDirectoryLayout } from '@harness-engineering-platform/hep-context/directory-layout'
import { createWorkspaceOperation } from '@harness-engineering-platform/hep-context/paths'
import { managementExecutionSandbox } from '../../../packages/host/hep-assistant-tools/src/management-execution-sandbox.ts'
import { bindManagementExecution, managementExecutionTransport } from '../../../packages/host/hep-assistant-tools/src/management-execution.ts'
import { bindWorkspaceFilesystem } from '../../../packages/host/hep-assistant-tools/src/workspace-filesystem.ts'

const program = new URL('../../../', import.meta.url).pathname
const require = createRequire(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))
const load = name => import(pathToFileURL(require.resolve(name)).href)

function prepareWorkspace(root) {
  mkdirSync(join(root, '.hep'))
  writeFileSync(join(root, '.hep/sources.json'), '{"directory_layout_version":3}\n')
  const { repositories } = workspaceDirectoryLayout(root)
  for (const path of Object.values(repositories)) {
    const repository = join(root, path)
    mkdirSync(repository, { recursive: true })
    execFileSync('git', ['-c', 'init.templateDir=', 'init', '-q', repository])
  }
  const worktree = join(root, repositories.business)
  const manager = dirname(worktree)
  const data = join(root, repositories.data)
  const authoredHome = join(root, repositories.managerHome)
  writeFileSync(join(manager, '.manager-workspace'), '')
  return { worktree, manager, data, authoredHome }
}

test('管理会话在 DSH 主机策略中只获准使用已绑定的隔离任务主机', {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'),
}, async t => {
  const root = createWorkspaceOperation(program, 'management-execution-policy')
  const { manager, data } = prepareWorkspace(root)
  const [{ Context }, { default: ExecHostRegistry }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-exec-host'),
  ])
  const ctx = new Context()
  t.after(async () => {
    try { await ctx.fiber.dispose() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  await ctx.plugin(ExecHostRegistry)
  const agent = { session: { header: { cwd: manager } } }
  let current = { kind: 'local' }, allowed, guard
  await ctx.plugin({ name: 'management-policy-fixture', apply(inner) {
    inner.provide('tools', { guard(callback) { guard = callback; return () => {} } })
    inner.provide('execHostPolicy', {
      setAllowedHosts(session, hosts) { assert.equal(session, agent.session); allowed = hosts },
      currentHost() { return current },
      async setCurrentHost(owner, host) { assert.equal(owner, agent); current = host },
    })
  } })
  await bindManagementExecution(ctx, data, async () => undefined, [])
  const result = await ctx.waterfall('agent/pre-step', { agent, signal: new AbortController().signal }, async () => '继续执行')
  assert.equal(result, '继续执行')
  assert.equal(current.kind, 'exec-host')
  assert.match(current.id, /^hep-manager-/)
  assert.deepEqual(allowed, [current])
  assert.equal(guard({ agent, definition: { host: 'bound' }, host: { id: current.id } }), undefined)
  assert.match(guard({ agent, definition: { host: 'bound' }, host: { id: 'other-host' } }), /没有绑定/)
})

test('管理终端保留普通工作区的 /tmp 任务别名，临时目录内的工作区仍可读写任务且顶层只读', {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'),
}, async t => {
  const root = createWorkspaceOperation(program, 'management-terminal')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { data } = prepareWorkspace(root)
  const { resolveRgPath } = await load('@deepseek-ai/dsh-util-ripgrep')
  const probe = `
    test -f .manager-workspace
    test "$XDG_CACHE_HOME" = "$TMPDIR"
    test "$(basename "$TMPDIR")" = tmp
    test "$(dirname "$(dirname "$TMPDIR")")" = "$PWD/.tmp"
    printf ok > "$TMPDIR/task"
    test "$(cat "$XDG_CACHE_HOME/task")" = ok
    printf ready > "$TMPDIR/../out/result"
    test "$(cat "$TMPDIR/../out/result")" = ready
    case "$PWD" in
      /tmp/*) test ! -w /tmp ;;
      *) test /tmp -ef "$TMPDIR" && test "$(cat /tmp/task)" = ok ;;
    esac`
  const run = `
    import { execFileSync } from 'node:child_process'
    import { managementExecutionSandbox } from '/program/packages/host/hep-assistant-tools/src/management-execution-sandbox.ts'
    const sandbox = managementExecutionSandbox(process.argv[1], process.execPath, '/daemon', '/rg')
    const command = ['/bin/bash', '-ec', process.argv[2]]
    const terminal = sandbox.terminal(sandbox.root, command, 'xterm')
    try { execFileSync(terminal.executable, terminal.args, { stdio: 'inherit' }) }
    finally { terminal.complete() }
    const launch = sandbox.open(sandbox.root)
    // 保留 open 的原始挂载、环境和工作目录，只将守护进程替换为相同的任务读写命令。
    const options = launch.args.slice(0, launch.args.indexOf('--') + 1)
    execFileSync(launch.executable, [...options, ...command], { stdio: 'inherit' })`
  // 在独立挂载命名空间中模拟两种路径，实际文件均由本次工作区暂存持有。
  for (const target of ['/work', '/tmp/work']) {
    execFileSync('/usr/bin/bwrap', [
      '--unshare-all', '--die-with-parent', '--clearenv', '--proc', '/proc', '--dev', '/dev', '--dir', '/tmp',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--ro-bind', join(program, 'packages'), '/program/packages', '--ro-bind', join(program, 'node_modules'), '/program/node_modules',
      '--ro-bind', process.execPath, '/node', '--ro-bind', require.resolve('@deepseek-ai/dsh-exec-host/daemon.js'), '/daemon',
      '--ro-bind', await resolveRgPath(), '/rg', '--bind', root, target, '--setenv', 'HOME', '/home/test', '--setenv', 'PATH', '/usr/bin:/bin',
      '--', '/node', '--experimental-transform-types', '--input-type=module', '-e', run, join(target, relative(root, data)), probe,
    ], { timeout: 15_000 })
  }
})

test('两个 DSH 执行宿主共用业务 Git 工作树和任务文件，宿主文件保持隔离', {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'),
}, async t => {
  const root = createWorkspaceOperation(program, 'management-execution')
  let disposeExecution = async () => {}
  t.after(async () => {
    try { await disposeExecution() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  const { worktree, manager, data, authoredHome } = prepareWorkspace(root)
  const allowed = join(worktree, 'AGENTS.md')
  const protectedFile = join(data, 'workspace.json')
  const homePrivate = join(authoredHome, '.credentials.yaml')
  mkdirSync(join(authoredHome, 'skills', 'fixture'), { recursive: true })
  writeFileSync(join(authoredHome, 'skills', 'fixture', 'SKILL.md'), '# 管理任务验收 Skill\n')
  writeFileSync(homePrivate, 'fixture only\n')
  writeFileSync(allowed, 'T46 业务工作树\n')
  writeFileSync(protectedFile, '{}\n')
  const hostServer = createServer(socket => socket.end('T46 本机测试端点'))
  await new Promise((resolve, reject) => hostServer.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => hostServer.close(resolve)))
  const port = hostServer.address().port

  const [{ Context }, { default: ExecHostRegistry }, { z }, { resolveRgPath }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-exec-host'), load('zod'), load('@deepseek-ai/dsh-util-ripgrep'),
  ])
  const ctx = new Context()
  const channels = []
  disposeExecution = async () => {
    await ctx.fiber.dispose()
    await Promise.all(channels)
  }
  await ctx.plugin(ExecHostRegistry, ExecHostRegistry.Config({}))
  const sandbox = managementExecutionSandbox(data, process.execPath, require.resolve('@deepseek-ai/dsh-exec-host/daemon.js'), await resolveRgPath())
  assert.throws(() => sandbox.open(data), /未获隔离执行授权/)
  const first = sandbox.open(manager)
  const second = sandbox.open(manager)
  const open = launch => {
    const handle = ctx.execHosts.handle(launch.taskId)
    const transport = managementExecutionTransport(launch)
    ctx.execHosts.register({ handle, displayName: '隔离测试' }, { async open(context) {
      const channel = await transport.open(context)
      channels.push(channel.ended)
      return channel
    } })
    return handle
  }
  const firstTemporary = join(manager, '.tmp', first.taskId, 'tmp')
  const privateFile = join(firstTemporary, 'private.txt')
  const link = join(firstTemporary, 'link')
  symlinkSync(protectedFile, link)
  const probe = ctx.execHosts.define(async ({ allowed, protectedFile, relativeOutside, homePrivate, privateFile, link, port, write }, env) => {
    if (write) await env.files.writeText(await env.files.resolve(privateFile), '临时文件', { kind: 'createIfAbsent' })
    const readable = async path => {
      try { return Boolean(await env.files.readText(await env.files.resolve(path))) }
      catch { return false }
    }
    const git = await env.exec(['/usr/bin/git', '-C', env.path.dirname(allowed), 'rev-parse', '--show-toplevel'])
    const child = await env.exec(['/bin/bash', '-c', 'test -r "$1" && test ! -e "$2" && test ! -e "$3" && test -d "$TMPDIR" && test -r "$HOME/.dsh/skills/fixture/SKILL.md"',
      't46', allowed, protectedFile, homePrivate])
    const network = await env.exec(['/dsh-runtime/node', '-e', `
      const net = require('node:net');
      const connection = net.createConnection({ host: '127.0.0.1', port: Number(process.argv[1]) });
      connection.once('connect', () => process.exit(1));
      connection.once('error', () => process.exit(0));
      connection.setTimeout(750, () => process.exit(2));
    `, String(port)])
    return { allowed: await readable(allowed), own: await readable(privateFile), outside: await readable(protectedFile),
      relativeOutside: await readable(relativeOutside), link: await readable(link), worktree: git.stdout.trim(), shell: child.exitCode,
      isolatedNetwork: network.exitCode === 0 }
  }, { result: z.object({ allowed: z.boolean(), own: z.boolean(), outside: z.boolean(), relativeOutside: z.boolean(),
    link: z.boolean(), worktree: z.string(), shell: z.number(), isolatedNetwork: z.boolean() }) })
  const inputs = { allowed, protectedFile, relativeOutside: relative(manager, protectedFile), homePrivate, privateFile, link, port }
  const options = { signal: AbortSignal.timeout(15_000), sandbox: { mode: 'workspace-write', workspaceRoot: manager } }
  const expected = { allowed: true, own: true, outside: false, relativeOutside: false, link: false, worktree, shell: 0, isolatedNetwork: true }
  const firstHost = open(first)
  const secondHost = open(second)
  assert.deepEqual(await probe(firstHost, { ...inputs, write: true }, options), expected)
  assert.deepEqual(await probe(secondHost, { ...inputs, write: false }, options), expected)

  bindWorkspaceFilesystem(ctx, sandbox)
  const preview = await ctx.fs.resolve(privateFile)
  assert.equal(Buffer.from(await ctx.fs.readByteRange(preview, { offset: 0, length: 6 })).toString(), '临时')
  assert.equal(Buffer.from(await ctx.fs.readBytes(preview, undefined, 64)).toString(), '临时文件')
  const text = await ctx.fs.streamText(preview)
  assert.equal((await Array.fromAsync(text)).join(''), '临时文件')
  await assert.rejects(ctx.fs.resolve(protectedFile), { code: 'FS_SANDBOX_DENIED' })
  await assert.rejects(ctx.fs.resolve(relative(manager, protectedFile), { cwd: manager }), { code: 'FS_SANDBOX_DENIED' })

  const commit = ctx.execHosts.define(async ({ worktree, author }, env) => {
    const receipt = await env.exec(['/usr/bin/git', '-C', worktree, '-c', `user.name=${author}`,
      '-c', 'user.email=t46-fixture@example.invalid', 'commit', '--allow-empty', '--no-gpg-sign', '-qm', author])
    return receipt.exitCode
  }, { result: z.number() })
  assert.equal(await commit(firstHost, { worktree, author: 'T46 Developer A' }, options), 0)
  assert.equal(await commit(secondHost, { worktree, author: 'T46 Developer B' }, options), 0)
  const changeConfig = ctx.execHosts.define(async (worktree, env) => {
    const receipt = await env.exec(['/usr/bin/git', '-C', worktree, 'config', '--local', 'user.name', 'T46 Shared Identity']);
    return receipt.exitCode
  }, { result: z.number() })
  assert.notEqual(await changeConfig(firstHost, worktree, options), 0)
  const authors = execFileSync('git', ['-C', worktree, 'log', '-2', '--format=%an|%cn'], { encoding: 'utf8' })
  assert.equal(authors, 'T46 Developer B|T46 Developer B\nT46 Developer A|T46 Developer A\n')
})
