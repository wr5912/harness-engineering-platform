import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { temporaryDirectory } from '../../../../tests/support/testkit.mts'

const shell = fileURLToPath(new URL('./build-image.sh', import.meta.url))
const fetchSource = readFileSync(shell, 'utf8').split("<<'FETCH_SOURCE'\n")[1].split('\nFETCH_SOURCE')[0]
const programRoot = resolve(import.meta.dirname, '../../../..')
const commitId = 'a'.repeat(40)

function fixture(t: TestContext) {
  return temporaryDirectory(t, 'hep-image-source-fetch-')
}

function programFixture(directory: string) {
  const program = join(directory, 'program')
  mkdirSync(program, { recursive: true })
  const packages = join(program, 'packages')
  if (!existsSync(packages)) symlinkSync(join(programRoot, 'packages'), packages, 'dir')
  return program
}

function git(directory: string, ...args: string[]) {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', timeout: 10_000 }).trim()
}

function commitAsset(directory: string, value: string) {
  writeFileSync(join(directory, 'asset.txt'), value)
  git(directory, 'add', 'asset.txt')
  git(directory, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', value)
  return git(directory, 'rev-parse', 'HEAD')
}

function repository(directory: string, value: string) {
  mkdirSync(directory)
  git(directory, 'init', '-q')
  return { directory, url: pathToFileURL(directory).href, commit: commitAsset(directory, value) }
}

function initializedTarget(target: string) {
  mkdirSync(target)
  git(target, 'init', '-q')
  return target
}

function fetchArgs(program: string, target: string, url: string, ref: string) {
  return ['--input-type=module', '-', program, target, url, ref]
}

function runFetch(program: string, target: string, url: string, ref: string, env = process.env, timeout = 15_000) {
  return spawnSync(process.execPath, fetchArgs(program, target, url, ref), { input: fetchSource, env, encoding: 'utf8', timeout })
}

function withExecutable(directory: string, name: string, script: string, env = process.env) {
  writeFileSync(join(directory, name), '#!/bin/sh\nexec "$FIXTURE_NODE" "$0.mjs" "$@"\n', { mode: 0o755 })
  writeFileSync(join(directory, name + '.mjs'), script)
  return { ...env, FIXTURE_NODE: process.execPath, PATH: directory + delimiter + process.env.PATH }
}

function fakeNetworkFetch(directory: string, failures: string[], url = 'https://github.com/example/dsh.git') {
  const state = join(directory, 'calls.json')
  const env = withExecutable(directory, 'git', `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('cat-file')) process.exit(1);
if (args.includes('rev-parse')) { console.log('${commitId}'); process.exit(0); }
if (!args.includes('fetch') || !/^(?:https:|git@)/.test(args.at(-2))) process.exit(0);
const target = process.env.FETCH_CALLS;
const calls = existsSync(target) ? JSON.parse(readFileSync(target, 'utf8')) : [];
calls.push(args);
writeFileSync(target, JSON.stringify(calls));
const failures = JSON.parse(process.env.FETCH_FAILURES), failure = failures[Math.min(calls.length - 1, failures.length - 1)];
if (failure) { console.error(failure); process.exit(128); }
console.error('Receiving objects: 100%');`,
  { ...process.env, FETCH_CALLS: state, FETCH_FAILURES: JSON.stringify(failures) })
  const result = runFetch(programFixture(directory), directory, url, commitId, env, 25_000)
  const calls: string[][] = JSON.parse(readFileSync(state, 'utf8'))
  return { result, calls }
}

function runBuild(t: TestContext, stage: 'fetch' | 'build') {
  const directory = fixture(t), program = join(directory, 'program'), adapter = join(program, 'packages/runtime/hep-business-runtime/adapter')
  mkdirSync(adapter, { recursive: true })
  const script = join(adapter, 'build-image.sh')
  copyFileSync(shell, script)
  const platform = join(program, 'packages/tooling/hep-deploy/platform-support'), binary = join(directory, 'bin')
  mkdirSync(platform, { recursive: true })
  mkdirSync(binary)
  writeFileSync(join(platform, 'tool-env.sh'), 'HEP_NODE="$FIXTURE_TOOL"\nHEP_APT_MIRROR=http://deb.debian.org/debian\n'
    + 'HEP_NPM_REGISTRY=https://npm.example/\nHEP_PIP_INDEX_URL=https://pip.example/simple/\n'
    + 'hep_command_storage() { TMPDIR=$(cd -- "$TMPDIR" && pwd -P); export TMPDIR; }\n')
  const upstream = repository(join(directory, 'upstream'), 'source')
  const cli = join(upstream.directory, 'apps', 'cli'), lock = 'lockfileVersion: 9.0\n'
  mkdirSync(cli, { recursive: true })
  writeFileSync(join(upstream.directory, 'pnpm-lock.yaml'), lock)
  writeFileSync(join(cli, 'executable'), '#!/bin/sh\n')
  chmodSync(join(cli, 'executable'), 0o755)
  git(upstream.directory, 'add', '.')
  const commit = commitAsset(upstream.directory, 'locked runtime')
  const metadata = { repository: upstream.url, commit, tree: git(upstream.directory, 'rev-parse', 'HEAD^{tree}'),
    pnpm_lock_sha256: createHash('sha256').update(lock).digest('hex'), package_manager: 'pnpm@10',
    node_base: 'node:fixture', platform: 'linux/amd64', cli_version: 'fixture',
    local_image_tag: 'runtime:fixture', build_fingerprint: 'fixture', image_input_digests: {} }
  const tool = join(binary, 'fixture-tool')
  writeFileSync(tool, String.raw`#!/bin/bash
set -eu
case "$1" in
  */apps/cli/dsh.mts|*/scripts/check/runner.mts) ;;
  buildx)
    case "$2" in
      version) ;;
      build)
        source_path=$(tail -n 1 -- "$FIXTURE_CONTEXTS")
        test ! -e "$source_path/.git"
        stat -c '%a' "$(dirname "$source_path")" "$source_path" "$source_path/apps/cli" \
          "$source_path/pnpm-lock.yaml" "$source_path/apps/cli/executable" > "$FIXTURE_MODES"
        exit 43 ;;
      *) exit 2 ;;
    esac ;;
  */image-identity.mts)
    case "$2" in
      --image-metadata) test -d "$4"; printf '%s\n' "$4" >> "$FIXTURE_CONTEXTS"; printf '%s\n' "$FIXTURE_METADATA" ;;
      *) exit 1 ;;
    esac ;;
  -e|-pe) exec "$FIXTURE_NODE" "$@" ;;
  --input-type=module)
    test -d "$4/.git"
    printf '%s\n' "$4" >> "$FIXTURE_CONTEXTS"
    if [[ "$FIXTURE_STAGE" == fetch ]]; then
      printf 'fixture fetch failure\n' >&2
      exit 37
    fi
    git -C "$4" fetch --quiet --depth=1 --no-tags -- "$5" "$6" ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 })
  symlinkSync(tool, join(binary, 'docker'))
  const parent = join(directory, 'selected scratch'), contexts = join(directory, 'contexts'), modes = join(directory, 'modes')
  mkdirSync(parent)
  writeFileSync(join(parent, 'keep'), 'unrelated')
  const result = spawnSync('bash', ['-c', 'umask 077; exec bash "$@"', 'runtime-fixture',
    script, '--evidence-output', join(directory, 'receipt.json'), '--build-network', 'host'], {
    cwd: directory, encoding: 'utf8', timeout: 10_000, env: { ...process.env, PATH: binary + delimiter + process.env.PATH,
      TMPDIR: 'selected scratch', HARNESS_ASSET_ROOT: join(directory, 'asset'), FIXTURE_TOOL: tool, FIXTURE_CONTEXTS: contexts,
      FIXTURE_NODE: process.execPath, FIXTURE_STAGE: stage, FIXTURE_METADATA: JSON.stringify(metadata), FIXTURE_MODES: modes },
  })
  return { parent, contexts, modes, result }
}

test('镜像按统一入口提供的 TMPDIR 暂存并在源码获取失败后只清理本批', t => {
  const { parent, contexts, result } = runBuild(t, 'fetch')
  assert.equal(result.status, 37, result.stderr)
  assert.match(result.stderr, /fixture fetch failure/)
  const [runtime, source] = readFileSync(contexts, 'utf8').trim().split('\n')
  assert.notEqual(runtime, source)
  const staging = dirname(runtime)
  assert.equal(staging, dirname(source))
  assert.equal(dirname(staging), parent)
  assert.ok(!existsSync(staging))
  assert.deepEqual(readdirSync(parent), ['keep'])
  assert.equal(readFileSync(join(parent, 'keep'), 'utf8'), 'unrelated')
})

test('严格 umask 下通过正式入口检出可供容器读取的源码', t => {
  const { parent, modes, result } = runBuild(t, 'build')
  assert.equal(result.status, 43, result.stderr)
  assert.deepEqual(readFileSync(modes, 'utf8').trim().split('\n'), ['700', '755', '755', '644', '755'])
  assert.deepEqual(readdirSync(parent), ['keep'])
})

test('GitHub 优先 SSH，HTTPS 临时故障重试同一固定提交', t => {
  const { result, calls } = fakeNetworkFetch(fixture(t), ['git@github.com: Permission denied (publickey).',
    'GnuTLS recv error (-110): The TLS connection was non-properly terminated.', ''])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(calls.length, 3)
  assert.ok(calls[0].includes('git@github.com:example/dsh.git'))
  assert.ok(calls[1].includes('https://github.com/example/dsh.git'))
  assert.deepEqual(calls[1], calls[2])
  for (const call of calls) {
    assert.ok(call.at(-1)?.startsWith(commitId + ':refs/hep-fetch/'))
    assert.ok(call.includes('--progress') && call.includes('http.lowSpeedTime=60'))
  }
  assert.ok(result.stderr.includes('GnuTLS recv error (-110)') && result.stderr.includes('重试（2/3）'))
  assert.equal(result.stdout, '')
})

for (const failure of ['fatal: Authentication failed', 'fatal: remote error: upload-pack: not our ref ' + commitId]) {
  test(`源码固定版本认证或引用失败时停止（${failure}）`, t => {
    const { result, calls } = fakeNetworkFetch(fixture(t), [failure], 'https://example.com/private/repository.git')
    assert.notEqual(result.status, 0)
    assert.equal(calls.length, 1)
    assert.ok(result.stderr.includes(failure))
  })
}

test('源码获取有限重试，错误日志不泄露来源凭据', t => {
  const url = 'https://user:private-password@example.com/repo.git?token=private-token'
  const { result, calls } = fakeNetworkFetch(fixture(t), ['GnuTLS recv error (-110) accessing ' + url], url)
  assert.notEqual(result.status, 0)
  assert.equal(calls.length, 3)
  assert.ok(calls.every(call => call.at(-2) === url && call.at(-1)?.startsWith(commitId + ':refs/hep-fetch/')))
  assert.ok(result.stderr.includes('GnuTLS recv error (-110)'))
  assert.doesNotMatch(result.stderr, /private-password|private-token/)
})

test('真实 Git 固定提交获取旧内容，后续复用同源对象并隔离不同来源', t => {
  const directory = fixture(t), program = programFixture(directory)
  const source = repository(join(directory, 'source-a'), 'locked')
  commitAsset(source.directory, 'newer')
  const first = initializedTarget(join(directory, 'first'))
  let result = runFetch(program, first, source.url, source.commit)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(git(first, 'rev-parse', 'FETCH_HEAD'), source.commit)
  assert.equal(git(first, 'show', 'FETCH_HEAD:asset.txt'), 'locked')
  renameSync(source.directory, source.directory + '-unavailable')
  const cached = initializedTarget(join(directory, 'cached'))
  result = runFetch(program, cached, source.url, source.commit)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /复用本机/)
  assert.equal(git(cached, 'show', 'FETCH_HEAD:asset.txt'), 'locked')
  const other = repository(join(directory, 'source-b'), 'source-b')
  result = runFetch(program, initializedTarget(join(directory, 'wrong-source')), other.url, source.commit)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /not our ref/)
  const correct = initializedTarget(join(directory, 'correct-source'))
  result = runFetch(program, correct, other.url, other.commit)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(git(correct, 'show', 'FETCH_HEAD:asset.txt'), 'source-b')
  assert.equal(readdirSync(join(program, '.hep/state/upstream-sources')).filter(name => name.endsWith('.git')).length, 2)
})

function detachedFetch(t: TestContext, program: string, target: string, url: string, ref: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, fetchArgs(program, target, url, ref), { detached: true, env, stdio: ['pipe', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  const result = new Promise<{ code: number | null, stderr: string }>((done, reject) => {
    child.once('error', reject)
    child.once('close', code => done({ code, stderr }))
  })
  function stop() {
    if (child.pid != null && child.exitCode == null && child.signalCode == null) process.kill(-child.pid, 'SIGTERM')
  }
  t.after(async () => { stop(); await result.catch(() => {}) })
  child.stdin.end(fetchSource)
  return { child, result, stop }
}

function realGit() {
  const result = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

test('获取阶段中断时保留失败状态，可以重新获取同一提交', { timeout: 20_000 }, async t => {
  const directory = fixture(t), program = programFixture(directory), source = repository(join(directory, 'source'), 'source')
  const binary = join(directory, 'bin'), marker = join(directory, 'fetch-started')
  mkdirSync(binary)
  const env = withExecutable(binary, 'git', `import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('fetch') && args.at(-2) === ${JSON.stringify(source.url)}) {
  writeFileSync(${JSON.stringify(marker)}, '');
  await new Promise(resolve => setTimeout(resolve, 60_000));
}
process.exit(spawnSync(${JSON.stringify(realGit())}, args, { stdio: 'inherit' }).status ?? 1);`)
  const task = detachedFetch(t, program, initializedTarget(join(directory, 'interrupted')), source.url, source.commit, env)
  const deadline = Date.now() + 10_000
  while (!existsSync(marker) && task.child.exitCode == null && Date.now() < deadline) await delay(20)
  assert.ok(existsSync(marker), '原生 fetch 没有进入预期阶段')
  task.stop()
  assert.notEqual((await task.result).code, 0)
  const retried = runFetch(program, initializedTarget(join(directory, 'retried')), source.url, source.commit)
  assert.equal(retried.status, 0, retried.stderr)
})

test('分支名每次读取远端最新提交，固定缓存不覆盖分支结果', t => {
  const directory = fixture(t), program = programFixture(directory), source = repository(join(directory, 'source'), 'first')
  const branch = git(source.directory, 'symbolic-ref', '--short', 'HEAD')
  const first = initializedTarget(join(directory, 'first'))
  let result = runFetch(program, first, source.url, branch)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(git(first, 'rev-parse', 'FETCH_HEAD'), source.commit)
  const commit = commitAsset(source.directory, 'second'), second = initializedTarget(join(directory, 'second'))
  result = runFetch(program, second, source.url, branch)
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /复用本机/)
  assert.equal(git(second, 'rev-parse', 'FETCH_HEAD'), commit)
  assert.equal(git(second, 'show', 'FETCH_HEAD:asset.txt'), 'second')
})

test('共享缓存的两个并发 fetch 各读取自己实际取得的分支', { timeout: 25_000 }, async t => {
  const directory = fixture(t), program = programFixture(directory), source = repository(join(directory, 'source'), 'first')
  const branch = git(source.directory, 'symbolic-ref', '--short', 'HEAD')
  git(source.directory, 'checkout', '-qb', 'other')
  const other = commitAsset(source.directory, 'other')
  const prime = runFetch(program, initializedTarget(join(directory, 'prime')), source.url, source.commit)
  assert.equal(prime.status, 0, prime.stderr)
  const binary = join(directory, 'bin'), firstDone = join(directory, 'first-done'), otherDone = join(directory, 'other-done')
  mkdirSync(binary)
  const env = withExecutable(binary, 'git', `import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const args = process.argv.slice(2), firstDone = ${JSON.stringify(firstDone)}, otherDone = ${JSON.stringify(otherDone)};
const git = () => spawnSync(${JSON.stringify(realGit())}, args, { stdio: 'inherit' }).status ?? 1;
if (!args.includes('fetch') || args.at(-2) !== ${JSON.stringify(source.url)}) process.exit(git());
const branch = args.at(-1).split(':', 1)[0];
async function wait(path) {
  const deadline = Date.now() + 10_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) process.exit(91);
    await delay(10);
  }
}
if (branch === 'other') await wait(firstDone);
const code = git();
if (code) process.exit(code);
if (branch === ${JSON.stringify(branch)}) { writeFileSync(firstDone, ''); await wait(otherDone); }
else { writeFileSync(otherDone, ''); }`)
  const firstTarget = initializedTarget(join(directory, 'first')), otherTarget = initializedTarget(join(directory, 'other'))
  const firstTask = detachedFetch(t, program, firstTarget, source.url, branch, env)
  const otherTask = detachedFetch(t, program, otherTarget, source.url, 'other', env)
  for (const result of await Promise.all([firstTask.result, otherTask.result])) assert.equal(result.code, 0, result.stderr)
  assert.equal(git(firstTarget, 'rev-parse', 'FETCH_HEAD'), source.commit)
  assert.equal(git(otherTarget, 'rev-parse', 'FETCH_HEAD'), other)
})
