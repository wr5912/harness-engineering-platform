import assert from 'node:assert/strict'
import { cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { createWorkspaceOperation } from '../../../../packages/host/hep-context/contracts/paths.ts'
import { stageStandalone, runtimeFiles } from '../../../../packages/runtime/hep-business-runtime/adapter/stage-standalone.mts'
import { standardImage } from '../../../../packages/runtime/hep-business-runtime/adapter/image-identity.mts'

const root = resolve(import.meta.dirname, '..')
const programRoot = resolve(root, '../../..')
const pathsContract = 'packages/host/hep-context/contracts/paths.ts'

function buildScratch(t) {
  const scratch = createWorkspaceOperation(programRoot, 'web-build')
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  return scratch
}

function copyCheckout(release) {
  const checkout = join(release, 'apps/web/dsh-adapter')
  mkdirSync(checkout, { recursive: true })
  mkdirSync(join(release, 'packages/host/hep-context/contracts'), { recursive: true })
  for (const contract of [pathsContract, 'packages/host/hep-context/contracts/dsh-runtime.ts']) {
    cpSync(join(programRoot, contract), join(release, contract))
  }
  for (const file of ['src', 'build.mjs', 'package.json']) cpSync(join(root, file), join(checkout, file), { recursive: true })
  symlinkSync(join(root, 'node_modules'), join(checkout, 'node_modules'), 'dir')
  return checkout
}

test('构建清单可复现，适配归档仅携带当前 Web 输出', t => {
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

  const program = join(temporary, 'program'), adapter = join(program, 'packages/runtime/hep-business-runtime/adapter')
  mkdirSync(adapter, { recursive: true })
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib'), { recursive: true })
  for (const file of runtimeFiles) writeFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib', file), 'export {}')
  mkdirSync(join(adapter, 'runtime-compat'))
  for (const file of ['runtime-environment.mts', 'sdk-preset.mts', 'sdk-profile.patch.yml', 'runtime-compat/index.ts', 'runtime-compat/package.json']) {
    writeFileSync(join(adapter, file), '')
  }
  cpSync(first, join(program, 'apps/web/dsh-adapter/lib'), { recursive: true })
  const staged = join(temporary, 'staged')
  stageStandalone(staged, program)
  assert.deepEqual(readdirSync(join(staged, 'web')).sort(), ['build.outputs.json', ...manifest.files].sort())
  writeFileSync(join(program, 'apps/web/dsh-adapter/lib/build.outputs.json'), JSON.stringify({ schemaVersion: 1, files: ['../outside.mjs'] }))
  assert.throws(() => stageStandalone(join(temporary, 'invalid'), program), /Web 构建输出清单无效/)
})

test('SDK 专用源码留给挂载包，标准镜像只对实际所用输入计算指纹', t => {
  const program = buildScratch(t)
  const adapter = join(program, 'packages/runtime/hep-business-runtime/adapter')
  cpSync(join(programRoot, 'packages/runtime/hep-business-runtime/adapter'), adapter, { recursive: true, filter: file => !file.split('/').includes('node_modules') })
  const web = join(program, 'apps/web/dsh-adapter/lib')
  mkdirSync(web, { recursive: true })
  const outputs = ['container-webserver.mjs', 'container-web-app.mjs']
  writeFileSync(join(web, 'build.outputs.json'), JSON.stringify({ schemaVersion: 1, files: outputs }))
  for (const file of outputs) writeFileSync(join(web, file), 'export {}')
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib'), { recursive: true })
  const npm = join(program, 'packages/tooling/hep-deploy/build/build-npm.mts')
  mkdirSync(dirname(npm), { recursive: true })
  writeFileSync(npm, 'export {}')
  mkdirSync(join(program, 'packages/host/hep-context/contracts'), { recursive: true })
  const paths = join(program, pathsContract)
  cpSync(join(programRoot, pathsContract), paths)
  for (const file of runtimeFiles) writeFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib', file), 'export {}')
  const fingerprint = () => standardImage({ adapter }).build_fingerprint
  const original = fingerprint()
  const mounted = ['sdk-module-links.mts', 'sdk-preset.mts', 'sdk-profile.patch.yml', 'sdk-runner.mts', 'sdk-task.mts']
  for (const file of mounted) writeFileSync(join(adapter, file), 'changed bind-mount source')
  const beforePaths = readFileSync(paths)
  writeFileSync(paths, Buffer.concat([beforePaths, Buffer.from('\nexport const pathsFixture = true\n')]))
  assert.equal(fingerprint(), original)
  const staged = join(program, 'staged')
  stageStandalone(staged, program)
  for (const file of ['sdk-preset.mts', 'sdk-profile.patch.yml']) assert.equal(readFileSync(join(staged, file), 'utf8'), 'changed bind-mount source')
  assert.equal(existsSync(join(staged, 'dependencies')), false)
  writeFileSync(join(adapter, 'standalone-deps/package-lock.json'), '{}')
  assert.notEqual(fingerprint(), original)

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
