import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const program = fileURLToPath(new URL('../../../../', import.meta.url))
const platform = join(program, 'packages/tooling/hep-deploy/platform-support')
const aliyun = 'http://mirrors.aliyun.com/debian', official = 'http://deb.debian.org/debian'
const defaultNpm = 'https://registry.npmmirror.com', defaultPip = 'https://mirrors.aliyun.com/pypi/simple/'
const registries = ['HEP_NPM_REGISTRY', 'npm_config_registry', 'NPM_CONFIG_REGISTRY', 'pnpm_config_registry', 'PNPM_CONFIG_REGISTRY', 'COREPACK_NPM_REGISTRY']
const pipAndApt = ['HEP_PIP_INDEX_URL', 'PIP_INDEX_URL', 'HEP_APT_MIRROR', 'PIP_NO_INDEX']

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-image-sources-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, env: { HOME: root, PATH: '/usr/bin:/bin', HARNESS_PROGRAM_ROOT: root, HEP_NODE: process.execPath } }
}

const choices: [Record<string, string>, string, string][] = [
  [{}, defaultNpm, defaultPip],
  [{ npm_config_registry: 'https://npm.example/', PIP_INDEX_URL: 'https://pip.example/simple' }, 'https://npm.example/', 'https://pip.example/simple'],
  [{ NPM_CONFIG_REGISTRY: 'https://npm-upper.example/', COREPACK_NPM_REGISTRY: 'https://ignored.example/' }, 'https://npm-upper.example/', defaultPip],
  [{ COREPACK_NPM_REGISTRY: 'https://corepack.example/' }, 'https://corepack.example/', defaultPip],
  [{ pnpm_config_registry: 'https://pnpm.example/' }, 'https://pnpm.example/', defaultPip],
  [{ PNPM_CONFIG_REGISTRY: 'https://pnpm-upper.example/' }, 'https://pnpm-upper.example/', defaultPip],
  [{ HEP_NPM_REGISTRY: 'https://chosen.example/', npm_config_registry: 'https://other.example/',
    HEP_PIP_INDEX_URL: 'https://chosen-pip.example/simple', PIP_INDEX_URL: 'https://other-pip.example/simple' },
  'https://chosen.example/', 'https://chosen-pip.example/simple'],
]

for (const [selected, npm, pip] of choices) {
  test(`统一环境将 ${Object.keys(selected)[0] ?? '默认下载源'} 传到真实 Node 子进程`, t => {
    const { root, env } = fixture(t)
    for (const file of ['apps/cli/package.json', 'apps/cli/paths.mts', 'packages/host/hep-context/contracts/paths.ts']) {
      const target = join(root, file)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(join(program, file), target)
    }
    const script = '. "$1"; shift; "$HEP_NODE" -e \'console.log(JSON.stringify(Object.fromEntries(process.argv.slice(1).map(key => [key, process.env[key]]))))\' "$@"'
    const result = spawnSync('bash', ['-eu', '-c', script, 'download-sources', join(platform, 'runtime-env.sh'), ...registries, ...pipAndApt],
      { cwd: root, env: { ...env, ...selected, PIP_NO_INDEX: '1' }, encoding: 'utf8', timeout: 10_000 })
    assert.equal(result.status, 0, result.stderr)
    const inherited = JSON.parse(result.stdout)
    assert.deepEqual(registries.map(name => inherited[name]), registries.map(() => npm))
    assert.deepEqual(pipAndApt.map(name => inherited[name]), [pip, pip, aliyun, '1'])
  })
}

const builds: [string, string, number][] = [['固定快照', '', 0], ['构建返回真实错误', 'build', 37]]

for (const [name, failure, exitCode] of builds) {
  test(`镜像构建前置核对与 Docker 参数（${name}）`, t => {
    const { root, env } = fixture(t)
    const source = readFileSync(new URL('./build-image.sh', import.meta.url), 'utf8')
    const start = source.indexOf('docker buildx build'), end = source.indexOf('\n"$task_node" "$task_repo_dir/packages/tooling/hep-deploy/standard-runtime-cli.mts"', start)
    assert.ok(start >= 0 && end > start)
    writeFileSync(join(root, 'docker'), '#!/bin/sh\nexec "$HEP_NODE" "$0.mjs" "$@"\n', { mode: 0o700 })
    writeFileSync(join(root, 'docker.mjs'), `
      import { appendFileSync } from 'node:fs'
      const args = process.argv.slice(2), mode = process.env.FIXTURE_FAILURE
      appendFileSync(process.env.FIXTURE_DOCKER_CALLS, JSON.stringify(args) + '\\n')
      if (args[0] !== 'buildx' || args[1] !== 'build') process.exitCode = 97
      else if (mode === 'build') { console.error('native build failure'); process.exitCode = 37 }
    `)
    const setup = `task_platform=linux/arm64\ntask_build_network=default\ntask_build_base=node@sha256:fixture\n` +
      'task_npm_registry=https://npm.example/\ntask_pip_index_url=https://pip.example/simple\n' +
      'task_source_dir=source\ntask_context=recipe\ntask_source_commit=commit\ntask_lock_sha=sha\n' +
      'task_cli_version=version\ntask_package_manager=pnpm@10\ntask_image_label_key=fingerprint\n' +
      'task_image_build_fingerprint=fixed\ntask_image_tag=runtime:fixture\n'
    const trace = join(root, 'docker.jsonl')
    const result = spawnSync('bash', ['-eu', '-c', setup + source.slice(start, end), 'image-preflight', import.meta.dirname], {
      cwd: root, env: { ...env, PATH: root + delimiter + env.PATH, FIXTURE_FAILURE: failure, FIXTURE_DOCKER_CALLS: trace, PIP_NO_INDEX: '1' },
      encoding: 'utf8', timeout: 20_000,
    })
    assert.equal(result.status, exitCode, result.stderr)
    const calls: string[][] = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const builds = calls.filter(args => args[0] === 'buildx')
    assert.equal(builds.length, exitCode === 1 ? 0 : 1)
    if (builds.length) {
      const [build] = builds
      assert.ok(!build.includes('--target'))
      assert.deepEqual(build.filter(arg => /^(dsh_source|standalone_runtime)=/.test(arg)), ['dsh_source=source'])
      assert.equal(build.at(-1), 'recipe')
      assert.equal(build[build.indexOf('--platform') + 1], 'linux/arm64')
      for (const arg of ['DSH_NPM_REGISTRY=https://npm.example/',
        'DSH_PIP_INDEX_URL=https://pip.example/simple', 'PIP_NO_INDEX=1']) assert.ok(build.includes(arg), arg)
    }
    if (exitCode === 37) assert.match(result.stderr, /native build failure/)
  })
}

const keyring = '/usr/share/keyrings/debian-archive-keyring.gpg'
const signedSource = (uri: string, suite: string) => `Types: deb\nURIs: ${uri}\nSuites: ${suite}\nComponents: main\nSigned-By: ${keyring}\n`

for (const [mirror, security] of [[aliyun, `${aliyun}-security`], [official, `${official}-security`],
  ['http://mirrors.tuna.tsinghua.edu.cn/debian', `${official}-security`]]) {
  test(`APT 源 ${mirror} 保持签名、重复验证及异常拒绝`, t => {
    const { root, env } = fixture(t), sources = join(root, 'debian.sources'), trace = join(root, 'apt-args')
    writeFileSync(sources, signedSource(official, 'bookworm bookworm-updates') + '\n' + signedSource(`${official}-security`, 'bookworm-security'))
    const source = readFileSync(new URL('./apt-mirror.sh', import.meta.url), 'utf8')
    const script = source.replace('task_sources=/etc/apt/sources.list.d/debian.sources', 'task_sources="$FIXTURE_SOURCES"')
    assert.notEqual(script, source, '测试必须使用临时 APT 源文件')
    writeFileSync(join(root, 'apt-get'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$FIXTURE_APT_ARGS"\nexit "${FIXTURE_APT_STATUS:-0}"\n', { mode: 0o700 })
    const invoke = (status = '0') => spawnSync('sh', ['-eu', '-s', '--', mirror], { cwd: root, input: script, encoding: 'utf8', timeout: 10_000,
      env: { ...env, PATH: root + delimiter + env.PATH, FIXTURE_SOURCES: sources, FIXTURE_APT_ARGS: trace, FIXTURE_APT_STATUS: status } })
    const result = invoke()
    assert.equal(result.status, 0, result.stderr)
    const content = readFileSync(sources, 'utf8'), args = readFileSync(trace, 'utf8')
    assert.equal(content, signedSource(mirror, 'bookworm bookworm-updates') + '\n' + signedSource(security, 'bookworm-security'))
    assert.match(args, /APT::Update::Error-Mode=any/)
    assert.doesNotMatch(args, /AllowInsecure|Check-Valid-Until=false/)
    rmSync(trace)
    const repeated = invoke()
    assert.equal(repeated.status, 0, repeated.stderr)
    assert.equal(readFileSync(sources, 'utf8'), content)
    assert.equal(readFileSync(trace, 'utf8'), args)
    assert.equal(invoke('100').status, 100)
    for (const [changed, diagnostic] of [
      [content.replace(`URIs: ${mirror}\n`, 'URIs: http://unexpected.invalid/debian\n'), /match neither Debian originals nor selected mirrors/],
      [content.replace(keyring, '/tmp/other.gpg'), /must retain both Debian archive keyring/],
    ] as const) {
      writeFileSync(sources, changed)
      rmSync(trace, { force: true })
      const rejected = invoke()
      assert.equal(rejected.status, 1, rejected.stderr)
      assert.match(rejected.stderr, diagnostic)
      assert.equal(existsSync(trace), false)
    }
  })
}

test('最终 Runtime Dockerfile 安装使用选定的 npm 与 pip 源和锁定依赖', () => {
  const runtime = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8').split('FROM ${DSH_NODE_BASE}').at(-1) ?? ''
  assert.ok(runtime.includes('npm ci --omit=dev --registry="$DSH_NPM_REGISTRY"'))
  assert.ok(runtime.includes('pip install --index-url "$DSH_PIP_INDEX_URL" --no-cache-dir --require-hashes'))
  assert.ok(runtime.includes('ARG PIP_NO_INDEX'))
  assert.doesNotMatch(runtime, /registry\.npmmirror\.com/)
})
