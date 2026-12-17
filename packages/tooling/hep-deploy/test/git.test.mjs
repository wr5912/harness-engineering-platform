import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { assertGitBundle, collectSystemGit, copyGitBundle } from '../git.mts'
import { isGlibcLibrary, run } from '../fsutil.mts'
import { gitVersion } from '../../../runtime/hep-business-runtime/adapter/run-record-files.mts'

test('系统 Git 收集使用宿主 glibc，完整执行初始化、归档与离线克隆', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-git-'))
  try {
    const bundle = join(root, 'git bundle')
    const { path: git } = collectSystemGit(bundle)
    assertGitBundle(bundle)
    assert.match(run(git, ['--version']), /^git version /)
    // git --version 不会装载 HTTP/HTTPS 辅助程序的依赖；这些依赖也必须随包交付。
    const helper = '/usr/lib/git-core/git-remote-https'
    assert.ok(existsSync(helper))
    for (const line of run('ldd', [helper]).split('\n')) {
      const match = line.match(/=>\s+(\/\S+)/)
      if (!match || isGlibcLibrary(match[1])) continue
      assert.ok(existsSync(join(bundle, 'root', match[1])), `缺少 HTTPS 辅助程序依赖 ${match[1]}`)
    }
    const repository = join(root, 'repository'), archive = join(root, 'source.bundle'), restored = join(root, 'restored')
    run(git, ['init', '-b', 'main', repository])
    writeFileSync(join(repository, 'asset'), 'offline asset\n')
    run(git, ['-C', repository, 'add', '.'])
    run(git, ['-C', repository, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture'])
    run(git, ['-C', repository, 'bundle', 'create', archive, '--all'])
    run(git, ['clone', archive, restored])
    assert.equal(run(git, ['-C', restored, 'show', 'HEAD:asset']), 'offline asset\n')
    assert.equal(run(git, ['-C', restored, 'status', '--porcelain']), '')
    const base = join(root, 'base'), source = join(root, 'source'), target = join(root, 'target')
    writeFileSync(base, 'first\nsecond\nthird\n')
    writeFileSync(source, 'first\nsecond\nsource\n')
    writeFileSync(target, 'target\nsecond\nthird\n')
    assert.equal(run(git, ['merge-file', '-p', '--diff3', target, base, source]), 'target\nsecond\nsource\n')
    writeFileSync(source, 'source\nsecond\nthird\n')
    const conflict = spawnSync(git, ['merge-file', '-p', '--diff3', target, base, source], { encoding: 'utf8' })
    assert.equal(conflict.status, 1, conflict.stderr)
    assert.match(conflict.stdout, /^<<<<<<< /m)
    assert.match(conflict.stdout, /^\|{7} /m)
    assert.equal(readFileSync(target, 'utf8'), 'target\nsecond\nthird\n', '-p 不应覆盖目标文件')

  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('外部 Git 资源附带运行库时只提醒并保留用户内容', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-git-check-'))
  try {
    const source = join(root, 'source'), destination = join(root, 'destination'), lib = join(source, 'root', 'lib')
    mkdirSync(join(source, 'root', 'usr', 'bin'), { recursive: true })
    mkdirSync(lib)
    writeFileSync(join(source, 'git'), '#!/bin/sh\necho git-fixture\n', { mode: 0o755 })
    writeFileSync(join(source, 'root', 'usr', 'bin', 'git'), '')
    writeFileSync(join(lib, 'libpcre2-8.so.0'), '')
    writeFileSync(join(lib, 'libz.so.1'), '')
    assertGitBundle(source)
    for (const name of ['libc.so.6', 'libpthread.so.0', 'libm-2.31.so', 'ld-linux-aarch64.so.1', 'ld-linux-x86-64.so.2']) {
      const path = join(lib, name)
      symlinkSync('missing-on-purpose', path)
      assert.equal(copyGitBundle(source, destination).version, 'git-fixture')
      assert.equal(readlinkSync(join(destination, 'root/lib', name)), 'missing-on-purpose')
      rmSync(destination, { recursive: true, force: true })
      rmSync(path)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('不同 PATH 来源统一包内 Git 布局，复制后不依赖原二进制路径', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-git-path-'))
  const originalPath = process.env.PATH
  try {
    for (const custom of [false, true]) await t.test(custom ? '自定义 PATH 中的真实 ELF' : '/usr/bin/git', () => {
      const source = join(root, custom ? 'custom bin' : 'system bin')
      mkdirSync(source)
      copyFileSync('/usr/bin/git', join(source, 'git'))
      process.env.PATH = custom ? `${source}:/usr/bin:/bin` : '/usr/bin:/bin'
      const bundle = join(root, custom ? 'custom bundle' : 'system bundle')
      const collected = collectSystemGit(bundle)
      assertGitBundle(bundle)
      const copied = copyGitBundle(bundle, `${bundle} copied`)
      rmSync(source, { recursive: true, force: true })
      assert.equal(run(collected.path, ['--version']).trim(), collected.version)
      assert.equal(run(copied.path, ['--version']).trim(), collected.version)
    })
  } finally {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    rmSync(root, { recursive: true, force: true })
  }
})

test('从已安装平台的 PATH 再次收集 Git，保留完整资源且不依赖原安装目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-git-repack-'))
  const originalPath = process.env.PATH
  try {
    const installed = join(root, 'installed git')
    collectSystemGit(installed)
    writeFileSync(join(installed, 'root/usr/lib/git-core/git-hep-fixture'), '#!/bin/sh\necho bundled-helper\n', { mode: 0o755 })
    process.env.PATH = `${installed}:${originalPath || '/usr/bin:/bin'}`
    const collected = collectSystemGit(join(root, 'repacked git'))
    rmSync(installed, { recursive: true, force: true })
    assert.deepEqual(readFileSync(join(root, 'repacked git/root/usr/bin/git')).subarray(0, 4), Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
    assert.match(run(collected.path, ['--version']), /^git version /)
    assert.equal(run(collected.path, ['hep-fixture']).trim(), 'bundled-helper')
    const repository = join(root, 'repository'), archive = join(root, 'source.bundle'), restored = join(root, 'restored')
    run(collected.path, ['init', '-b', 'main', repository])
    writeFileSync(join(repository, 'asset'), 'repacked asset\n')
    run(collected.path, ['-C', repository, 'add', '.'])
    run(collected.path, ['-C', repository, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture'])
    run(collected.path, ['-C', repository, 'bundle', 'create', archive, '--all'])
    run(collected.path, ['bundle', 'list-heads', archive, 'HEAD'])
    run(collected.path, ['clone', archive, restored])
    assert.equal(readFileSync(join(restored, 'asset'), 'utf8'), 'repacked asset\n')
  } finally {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    rmSync(root, { recursive: true, force: true })
  }
})

test('安装器生成工具与三个入口不污染程序Git，源码修改及普通新增文件仍可见', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-installed-git-'))
  try {
    const git = args => run('git', ['-C', root, ...args])
    git(['init', '-b', 'main'])
    git(['config', 'core.excludesFile', '/dev/null'])
    copyFileSync(new URL('../../../../.gitignore', import.meta.url), join(root, '.gitignore'))
    const source = 'packages/runtime/hep-business-runtime/adapter/evaluation-wait.mts'
    mkdirSync(join(root, 'packages/runtime/hep-business-runtime/adapter'), { recursive: true })
    copyFileSync(new URL('../../../../' + source, import.meta.url), join(root, source))
    git(['add', '.'])
    git(['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', '安装来源夹具'])
    const version = () => gitVersion(root)
    const commit = git(['rev-parse', 'HEAD']).trim()
    const clean = () => {
      assert.equal(git(['status', '--porcelain']), '')
      assert.deepEqual(version(), { commit, dirty: false, changed_path_count: 0 })
    }
    clean()
    // 与 installRuntime 当前输出一致；文件仅模拟安装布局，不执行工具夹具。
    for (const path of ['.hep/toolchain/installed/bin/dsh', '.hep/toolchain/installed/bin/hep-env.sh', '.hep/toolchain/installed/bin/hep-start', '.hep/toolchain/installed/dsh/apps/cli/lib/bin.js',
      '.hep/toolchain/installed/git/git', '.hep/toolchain/installed/node/bin/node', '.hep/toolchain/installed/pnpm/bin/pnpm', '.hep/toolchain/installed/python/bin/python3',
      '.hep/toolchain/installed/python-site/yaml/__init__.py']) {
      mkdirSync(join(root, path, '..'), { recursive: true })
      writeFileSync(join(root, path), 'installed runtime fixture\n')
    }
    clean()
    writeFileSync(join(root, source), '修改已跟踪的适配器源码\n')
    assert.equal(version().dirty, true)
    assert.match(git(['status', '--porcelain']), /evaluation-wait\.mts/)
    copyFileSync(new URL('../../../../' + source, import.meta.url), join(root, source))
    clean()
    for (const path of ['apps/cli/new-tool.mts', 'packages/runtime/hep-business-runtime/adapter/new-source.mts']) {
      mkdirSync(join(root, path, '..'), { recursive: true })
      writeFileSync(join(root, path), 'export const source = true\n')
      assert.equal(version().dirty, true)
      assert.ok(git(['status', '--porcelain', '--untracked-files=all']).includes(path))
      rmSync(join(root, path))
      clean()
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
