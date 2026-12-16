import assert from 'node:assert/strict'
import { cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { createWorkspaceOperation } from '../../../../platform/workspace-scratch.mts'
import { stageStandalone, runtimeFiles, sdkFiles } from '../../dsh-container/stage-standalone.mts'

const root = resolve(import.meta.dirname, '..')

function buildScratch(t) {
  const scratch = createWorkspaceOperation(resolve(root, '../../..'), 'web-build')
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  return scratch
}

function copyCheckout(release) {
  const checkout = join(release, 'runtime/adapters/dsh-web')
  mkdirSync(checkout, { recursive: true })
  mkdirSync(join(release, 'platform'))
  cpSync(resolve(root, '../../../platform/paths.mts'), join(release, 'platform/paths.mts'))
  cpSync(resolve(root, '../../../platform/workspace-scratch.mts'), join(release, 'platform/workspace-scratch.mts'))
  for (const file of ['src', 'build.mjs', 'package.json']) cpSync(join(root, file), join(checkout, file), { recursive: true })
  symlinkSync(join(root, 'node_modules'), join(checkout, 'node_modules'), 'dir')
  return checkout
}

test('构建清单可复现，镜像只装入当前输出并保留旧进程文件', t => {
  const temporary = buildScratch(t)
  const first = join(temporary, 'first'), second = join(temporary, 'second')
  const linkedCheckout = copyCheckout(join(temporary, 'release-checkout'))
  mkdirSync(first)
  writeFileSync(join(first, 'chunk-OBSOLETE.mjs'), 'old process artifact')
  execFileSync(process.execPath, ['build.mjs', '--out-dir', first], { cwd: root })
  execFileSync(process.execPath, ['build.mjs', '--out-dir', second], { cwd: linkedCheckout })
  assert.deepEqual(readdirSync(resolve(linkedCheckout, '../../../.tmp/work')), [])
  const manifest = JSON.parse(readFileSync(join(first, 'build.outputs.json'), 'utf8'))
  assert.deepEqual(manifest, JSON.parse(readFileSync(join(second, 'build.outputs.json'), 'utf8')))
  assert.equal(existsSync(join(first, 'chunk-OBSOLETE.mjs')), true)
  assert.equal(manifest.files.includes('chunk-OBSOLETE.mjs'), false)
  assert.ok(manifest.files.includes('container-webserver.mjs'))
  for (const file of manifest.files) assert.deepEqual(readFileSync(join(first, file)), readFileSync(join(second, file)))

  const program = join(temporary, 'program'), adapter = join(program, 'runtime/adapters/dsh-container')
  mkdirSync(adapter, { recursive: true })
  mkdirSync(join(program, 'platform/plugin/lib'), { recursive: true })
  for (const file of runtimeFiles) writeFileSync(join(program, 'platform/plugin/lib', file), 'export {}')
  for (const file of sdkFiles) writeFileSync(join(adapter, file), '')
  for (const directory of ['standalone-deps', 'runtime-compat', 'workspace-files']) mkdirSync(join(adapter, directory))
  cpSync(first, join(program, 'runtime/adapters/dsh-web/lib'), { recursive: true })
  const staged = join(temporary, 'staged')
  stageStandalone(staged, program)
  assert.deepEqual(readdirSync(join(staged, 'web')).sort(), ['build.outputs.json', ...manifest.files].sort())
  writeFileSync(join(program, 'runtime/adapters/dsh-web/lib/build.outputs.json'), JSON.stringify({ schemaVersion: 1, files: ['../outside.mjs'] }))
  assert.throws(() => stageStandalone(join(temporary, 'invalid'), program), /Web 构建输出清单无效.*build.outputs.json/)
})

test('重建 Web 制品保留硬链接快照和已发布的旧分块', t => {
  const temporary = buildScratch(t)
  const checkout = copyCheckout(join(temporary, 'checkout'))
  const frozen = join(temporary, 'frozen'), output = join(temporary, 'output')
  mkdirSync(frozen)
  const build = () => execFileSync(process.execPath, ['build.mjs', '--out-dir', output], { cwd: checkout })
  build()
  const manifestName = 'build.outputs.json'
  const firstManifest = readFileSync(join(output, manifestName))
  const { files } = JSON.parse(firstManifest.toString())
  const snapshot = new Map([manifestName, ...files].map(file => [file, readFileSync(join(output, file))]))
  for (const file of snapshot.keys()) linkSync(join(output, file), join(frozen, file))

  const sharedSource = join(checkout, 'src/index.ts')
  const source = readFileSync(sharedSource, 'utf8')
  assert.match(source, /无效 Web 基址/)
  writeFileSync(sharedSource, source.replace('无效 Web 基址', '无效 Web 基址（下一次构建）'))
  build()

  assert.notDeepEqual(readFileSync(join(output, manifestName)), firstManifest)
  assert.notDeepEqual(readFileSync(join(output, 'platform-webserver.mjs')), snapshot.get('platform-webserver.mjs'))
  for (const [file, bytes] of snapshot) assert.deepEqual(readFileSync(join(frozen, file)), bytes, file)
  for (const file of files.filter(file => file.startsWith('chunk-'))) assert.deepEqual(readFileSync(join(output, file)), snapshot.get(file), file)
})
