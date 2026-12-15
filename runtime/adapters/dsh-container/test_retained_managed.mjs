import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const helper = fileURLToPath(new URL('./retained-managed.mts', import.meta.url))
const agentId = 'fixture-agent', name = 'test-voice'
const base = `agents/${agentId}/dsh/managed/${name}`, prefix = `/opt/dsh-managed/${name}/`
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const manifest = (path, bytes) => ({ path: prefix + path, sha256: sha256(bytes) })
const contents = {
  'main.js': '旧字节\r\n', 'nested/词 表\t一\n.txt': '原字节\n',
  'nested/音频.bin': Buffer.from([0, 255, 10, 13, 0]), 'nested/empty': '',
  '.gitignore': '*.ignored\n', '.gitattributes': 'nested/音频.bin export-ignore\n', 'entry.sh': '#!/bin/sh\n',
}

function fixture(t) {
  const tmp = realpathSync(tmpdir()), root = mkdtempSync(join(tmp, 'retained-managed-'))
  assert.equal(dirname(root), tmp)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repository = join(root, '业务 repo'), state = join(root, 'private-state'), target = join(state, 'retained')
  mkdirSync(repository); mkdirSync(state, { mode: 0o700 })
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const git = (...args) => execFileSync('git', args, { cwd: repository, env, encoding: 'utf8' }).trim()
  const put = (path, bytes) => {
    const absolute = join(repository, base, path)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, bytes)
  }
  git('init', '-q', '--object-format=sha1'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid')
  for (const [path, bytes] of Object.entries(contents)) put(path, bytes)
  git('add', '--', base); git('update-index', '--chmod=+x', `${base}/entry.sh`); git('commit', '-qm', 'pinned')
  const commit = git('rev-parse', 'HEAD')
  const files = [{ path: '/work/harness/workspace/.agents/skills/demo/SKILL.md', sha256: sha256('unrelated') },
    ...Object.entries(contents).reverse().map(([path, bytes]) => manifest(path, bytes))]
  return { repository, state, target, git, put, input: { repository, agentId, name, commit, files } }
}

function run(input, env = process.env, nodeArgs = []) {
  return spawnSync(process.execPath, [...nodeArgs, helper], { input: JSON.stringify(input), encoding: 'utf8', env, timeout: 15000 })
}

function success(input, ...args) {
  const result = run(input, ...args)
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  return JSON.parse(result.stdout)
}

function reject(input, reason) {
  const result = run(input)
  assert.ifError(result.error)
  assert.equal(result.status, 1, result.stderr)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, reason)
}

function readDirectory(path, prefix = '') {
  const out = []
  for (const name of readdirSync(path)) {
    const file = join(path, name), relative = prefix + name, info = lstatSync(file)
    if (info.isDirectory()) {
      assert.equal(info.mode & 0o777, 0o755)
      out.push(...readDirectory(file, relative + '/'))
    } else {
      assert.ok(info.isFile())
      assert.equal(info.mode & 0o777, relative === 'entry.sh' ? 0o555 : 0o444)
      out.push([relative, readFileSync(file)])
    }
  }
  return out
}

test('旧提交预览只读、不使用当前工作树、环境覆盖或 replacement；物化逐字节与权限一致', t => {
  const { repository, state, target, git, put, input } = fixture(t)
  put('main.js', '新版')
  git('add', '--', base); git('commit', '-qm', 'newer')
  git('replace', input.commit, git('rev-parse', 'HEAD'))
  put('main.js', '未提交'); put('new-untracked', '不应装载')
  const gitFiles = ['HEAD', 'index'].map(path => join(repository, '.git', path))
  const originals = gitFiles.map(path => readFileSync(path))
  const preview = { directory: name, commit: input.commit, fileCount: Object.keys(contents).length }
  const env = { ...process.env, GIT_DIR: target, GIT_OBJECT_DIRECTORY: target }
  assert.deepEqual(success(input, env), preview)
  assert.deepEqual(success({ ...input, commit: input.commit.toUpperCase() }), preview)
  assert.deepEqual(readdirSync(state), [])
  assert.deepEqual(gitFiles.map(path => readFileSync(path)), originals)

  assert.deepEqual(success({ ...input, destination: target }, process.env,
    ['--import', 'data:text/javascript,process.umask(0o077)']), preview)
  assert.equal(lstatSync(target).mode & 0o777, 0o755)
  assert.deepEqual(Object.fromEntries(readDirectory(target)), Object.fromEntries(
    Object.entries(contents).map(([path, bytes]) => [path, Buffer.from(bytes)]),
  ))
  assert.deepEqual(gitFiles.map(path => readFileSync(path)), originals)
  reject({ ...input, destination: target }, /EEXIST/)
  assert.deepEqual(Object.fromEntries(readDirectory(target)), Object.fromEntries(
    Object.entries(contents).map(([path, bytes]) => [path, Buffer.from(bytes)]),
  ))
})

test('仅接受对象身份为 commit 的完整 40 位 SHA', t => {
  const { input, git } = fixture(t)
  git('tag', '-a', 'old-release', '-m', 'tag')
  const fake = 'f'.repeat(40)
  git('update-ref', `refs/heads/${fake}`, input.commit)
  for (const commit of ['HEAD', 'old-release', input.commit.slice(0, 12), input.commit + '^{}']) {
    reject({ ...input, commit }, /40 位 Git commit/)
  }
  for (const commit of [git('rev-parse', 'old-release'), git('rev-parse', `HEAD:${base}`), git('rev-parse', `HEAD:${base}/main.js`), fake]) {
    reject({ ...input, commit }, /不是本地 Git commit/)
  }
  reject({ ...input, repository: join(input.repository, base) }, /工作树根目录/)
})

test('清单路径、摘要与 Git 闭包严格相等，任何失败不创建目标', t => {
  const { input, state, target } = fixture(t)
  const main = manifest('main.js', contents['main.js'])
  const withoutMain = input.files.filter(file => file.path !== main.path)
  for (const [files, reason] of [
    [withoutMain, /清单之外/], [[...input.files, manifest('missing', '')], /缺少 applied 清单文件/],
    [[...withoutMain, manifest('main.js', '错误摘要')], /SHA-256/], [[...input.files, main], /重复路径/],
    [[...withoutMain, manifest('nested/词表\t一\n.txt', '原字节\n')], /清单之外/],
    [[...withoutMain, { ...main, path: '/wrong/root/main.js' }], /清单之外/],
    [[...withoutMain, { ...main, sha256: 'bad' }], /清单条目无效/],
  ]) reject({ ...input, files, destination: target }, reason)
  assert.deepEqual(readdirSync(state), [])
})

test('拒绝异常名称、越界和不规范清单路径', t => {
  const { input } = fixture(t)
  for (const name of ['../voice', 'voice/other', 'voice\\other', '1voice', 'VOICE', 'voice-', 'voice--extra', 'cache']) {
    reject({ ...input, name }, /目录名称/)
  }
  reject({ ...input, agentId: 'a/../b' }, /智能体/)
  for (const path of ['../outside', '../test-voice/main.js', './main.js', '/main.js', 'nested//a', 'win\\path', 'nul\0byte', 'nested/']) {
    reject({ ...input, files: [...input.files, manifest(path, '')] }, /不是规范路径/)
  }
  reject({ ...input, destination: 'relative-path' }, /规范的绝对路径/)
})

test('拒绝 Git 目录内的 symlink 和 gitlink，即使目标或对象在本地', t => {
  const { input, state, target, git } = fixture(t)
  symlinkSync('main.js', join(input.repository, base, 'link'))
  git('add', '--', base); git('commit', '-qm', 'symlink')
  reject({ ...input, commit: git('rev-parse', 'HEAD'), destination: target }, /符号链接/)
  git('update-index', '--force-remove', `${base}/link`)
  git('update-index', '--add', '--cacheinfo', `160000,${input.commit},${base}/submodule`)
  git('commit', '-qm', 'submodule')
  reject({ ...input, commit: git('rev-parse', 'HEAD'), destination: target }, /子模块/)
  assert.deepEqual(readdirSync(state), [])
})

test('拒绝任何不在 observer 闭包的隐藏、排除和依赖目录', t => {
  const { input, git, put } = fixture(t)
  for (const path of ['.hidden', '.settings/value', '.gitignore/nested', 'nested/notes.md', 'nested/ATTACHMENTS/extra.js', 'node_modules/pkg/index.js']) {
    // .gitignore 已是合法普通文件；仅在清单中测试伪装为目录的同名路径。
    reject({ ...input, files: [...input.files, manifest(path, '')] }, /隐藏、observer 排除或 node_modules/)
    if (path.startsWith('.gitignore/')) continue
    put(path, '')
    git('add', '-f', '--', `${base}/${path}`); git('commit', '-qm', 'excluded')
    reject({ ...input, commit: git('rev-parse', 'HEAD') }, /隐藏、observer 排除或 node_modules/)
    git('update-index', '--force-remove', `${base}/${path}`)
  }
})

test('partial clone 缺对象时离线失败，不调用传输程序', t => {
  const { input, git, state, target } = fixture(t)
  git('update-index', '--cacheinfo', `100644,${'a'.repeat(40)},${base}/main.js`)
  const commit = git('commit-tree', git('write-tree', '--missing-ok'), '-m', 'missing blob')
  git('remote', 'add', 'origin', 'retained-probe::never-contact')
  git('config', 'extensions.partialClone', 'origin'); git('config', 'remote.origin.promisor', 'true')
  const probe = 'git-remote-retained-probe'
  writeFileSync(join(state, probe), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(join(state, 'called'))}, '')\n`, { mode: 0o700 })
  const result = run({ ...input, commit, destination: target }, { ...process.env, PATH: `${state}:${process.env.PATH}` })
  assert.ifError(result.error)
  assert.equal(result.status, 1, result.stderr)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /离线读取 Git cat-file|对象缺失/)
  assert.deepEqual(readdirSync(state), [probe])
})

test('已存在的目录或符号链接不是可写的新目标', t => {
  const { input, state, target } = fixture(t)
  const existing = join(state, 'existing')
  mkdirSync(existing)
  symlinkSync(existing, target)
  reject({ ...input, destination: target }, /EEXIST/)
  assert.ok(lstatSync(target).isSymbolicLink())
  assert.deepEqual(readdirSync(existing), [])
})
