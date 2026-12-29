import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { browserToolsLabel, browserToolsReference } from '../../../runtime/hep-business-runtime/adapter/browser-tools.mts'
import { copyBrowserTools, installBrowserTools } from '../browser-image.mts'
import { bundlePaths } from '../bundle-layout.mts'
import { prepareBrowserTools } from '../prepare.mts'
import { command, write } from './agent-fixture.mjs'

function browserToolsFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-browser-archive-'))
  const program = join(root, bundlePaths.program), adapter = 'packages/runtime/hep-business-runtime/adapter/'
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const name of ['source.lock.json', 'Dockerfile.tools', 'apt-mirror.sh', 'browser-deps/package.json',
    'browser-deps/package-lock.json', 'dsh-browser-inspect.mjs', 'dsh-eval-browser.mjs']) {
    const target = join(program, adapter, name)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(new URL('../../../../' + adapter + name, import.meta.url), target)
  }
  const { tag, fingerprint } = browserToolsReference('amd64', program)
  const labels = { [browserToolsLabel]: fingerprint }
  const config = JSON.stringify({ architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: [] }, config: { Labels: labels } })
  const digest = createHash('sha256').update(config).digest('hex'), id = `sha256:${digest}`
  const archive = join(root, 'source.tar'), imageRoot = join(root, 'fixture-image')
  write(join(imageRoot, 'manifest.json'), JSON.stringify([{ Config: digest + '.json', RepoTags: [tag], Layers: [] }]))
  write(join(imageRoot, digest + '.json'), config)
  command('tar', ['-cf', archive, 'manifest.json', digest + '.json'], imageRoot)
  const imageState = join(root, 'docker-state.json')
  write(imageState, JSON.stringify({ image: { Id: id, Os: 'linux', Architecture: 'amd64', RepoTags: [tag], Config: { Labels: labels } }, archive, available: true }))
  write(join(root, 'bin/docker'), `#!/usr/bin/env node
const fs = require('node:fs');
const stateFile = process.env.HEP_BROWSER_TEST_IMAGE;
const state = JSON.parse(fs.readFileSync(stateFile));
const args = process.argv.slice(2);
if (args[0] === 'image' && args[1] === 'inspect' && state.available) console.log(JSON.stringify([state.image]));
else if (args[0] === 'info' || args[0] === 'buildx' && args[1] === 'version') process.exitCode = 0;
else if (args[0] === 'save') {
  if (args.at(-1) !== state.image.Id) throw Error('docker save expected the full Image ID');
  fs.copyFileSync(state.archive, args[2]);
}
else if (args[0] === 'load') {
  state.available = true; fs.writeFileSync(stateFile, JSON.stringify(state));
  console.log('Loaded image: ' + state.image.RepoTags[0]);
} else process.exitCode = 1;
`, 0o755)
  const previous = { path: process.env.PATH, image: process.env.HEP_BROWSER_TEST_IMAGE }
  process.env.PATH = `${join(root, 'bin')}:${previous.path}`
  process.env.HEP_BROWSER_TEST_IMAGE = imageState
  t.after(() => {
    process.env.PATH = previous.path
    if (previous.image === undefined) delete process.env.HEP_BROWSER_TEST_IMAGE
    else process.env.HEP_BROWSER_TEST_IMAGE = previous.image
  })
  return { root, program, imageState, tag, fingerprint, id }
}

test('浏览器工具离线归档随冻结程序核对，错误身份在导入前失败', t => {
  const { root, program, imageState, tag, fingerprint, id } = browserToolsFixture(t)
  const entry = copyBrowserTools(root, 'amd64')
  assert.deepEqual(entry, { archive: `${bundlePaths.images}/hep-tools-browser-amd64.tar`, arch: 'amd64', tag, fingerprint, id })
  const state = JSON.parse(readFileSync(imageState, 'utf8'))
  writeFileSync(imageState, JSON.stringify({ ...state, available: false }))
  assert.throws(() => installBrowserTools(root, program, 'amd64', { ...entry, id: 'sha256:' + 'a'.repeat(64) }), /归档的镜像身份/)
  assert.equal(JSON.parse(readFileSync(imageState, 'utf8')).available, false)
  assert.deepEqual(installBrowserTools(root, program, 'amd64', entry), { id, tag, loaded: true })
  assert.deepEqual(installBrowserTools(root, program, 'amd64', entry), { id, tag, loaded: false })
})

test('完整打包复用匹配的浏览器工具镜像，冷缓存只在线构建', async t => {
  const { root, program, imageState, tag } = browserToolsFixture(t)
  const build = join(root, 'browser-build.json')
  write(join(program, 'packages/tooling/hep-deploy/bootstrap-docker.sh'), 'exit 0\n')
  write(join(program, 'packages/runtime/hep-business-runtime/adapter/browser-tools.mts'), `
import { readFileSync, writeFileSync } from 'node:fs'
if (process.argv[2] !== 'build-tools') process.exit(0)
const path = process.env.HEP_BROWSER_TEST_IMAGE
const state = JSON.parse(readFileSync(path, 'utf8'))
writeFileSync(path, JSON.stringify({ ...state, available: true }))
writeFileSync(${JSON.stringify(build)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }))
`)
  const progress = []
  const onProgress = ({ message }) => progress.push(message)
  await prepareBrowserTools(program, root, 'amd64', { offline: true, onProgress })
  assert.ok(!existsSync(build))
  assert.ok(progress.some(message => message.includes('复用浏览器工具镜像')))
  const state = JSON.parse(readFileSync(imageState, 'utf8'))
  const mislabeled = { ...state.image, Config: { Labels: { [browserToolsLabel]: '0'.repeat(64) } } }
  writeFileSync(imageState, JSON.stringify({ ...state, image: mislabeled }))
  await assert.rejects(prepareBrowserTools(program, root, 'amd64'), /本地浏览器工具镜像的架构或输入摘要不匹配/)
  writeFileSync(imageState, JSON.stringify({ ...state, available: false }))
  await assert.rejects(prepareBrowserTools(program, root, 'amd64', { offline: true }), /离线准备缺少浏览器工具镜像/)
  assert.throws(() => copyBrowserTools(root, 'amd64'), /缺少冻结程序所需的浏览器工具镜像/)
  assert.ok(!existsSync(build))
  await prepareBrowserTools(program, root, 'amd64', { onProgress })
  assert.deepEqual(JSON.parse(readFileSync(build, 'utf8')), { cwd: program, args: ['build-tools', '--arch', 'amd64', '--data-root', root, '--json'] })
  assert.ok(progress.some(message => message.includes('正在打包机准备浏览器工具镜像')))
  assert.equal(copyBrowserTools(root, 'amd64')?.tag, tag)
  assert.equal(copyBrowserTools(join(root, 'legacy'), 'amd64'), undefined)
})
