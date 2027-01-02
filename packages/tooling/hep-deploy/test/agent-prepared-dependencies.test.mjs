import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { prepareAgentResources } from '../agent/prepare.mts'
import { previewAgentPackage, packAgent } from '../agent/pack.mts'
import { zipExtract } from '../fsutil.mts'
import { fixture, write, catalog, writeLockedDshPeers } from './agent-fixture.mjs'

function prepareBusinessDependency(t, f) {
  writeLockedDshPeers(t, f.program, { '@deepseek-ai/cordis': '4.0.5' })
  write(join(f.candidate, 'dsh-home/profiles/web/harness-bundle/plugins/import-plugin/package.json'), '{"dependencies":{"fixture":"1.0.0"},"peerDependencies":{"@deepseek-ai/cordis":"4.0.5"}}')
  const modules = join(f.data, '.hep/state/asset-dependencies', f.id, 'legacy/node_modules')
  write(join(modules, 'fixture/package.json'), '{"name":"fixture","version":"1.0.0"}')
  write(join(modules, 'fixture/index.js'), 'export default "legacy-host-byte"\n')
  write(join(f.data, '.hep/state/asset-dependencies', f.id, 'current.json'), '{"digest":"legacy"}')
  return modules
}

test('标准镜像覆盖声明后，旧准备目录变化不进入新包', async t => {
  const f = fixture(t), modules = prepareBusinessDependency(t, f)
  catalog(f, { fixture: '1.0.0' })
  assert.equal(previewAgentPackage(f.input).resourceReady, true)
  const result = await packAgent(f.input, { onProgress(progress) {
    if (progress.stage === 'snapshot') write(join(modules, 'fixture/index.js'), 'ignored host cache\n')
  } })
  const extracted = join(f.root, 'extracted')
  zipExtract(result.archive, extracted)
  assert.equal(existsSync(join(extracted, 'harness/dsh-home/profiles/web/harness-bundle/plugins/import-plugin/node_modules')), false)
})

test('资源准备仅保存共享镜像，不把业务准备目录变成部署依赖', async t => {
  const f = fixture(t), target = join(f.root, 'image-cache')
  prepareBusinessDependency(t, f)
  catalog(f, { fixture: '1.0.0' })
  const input = { ...f.input, resourcesDir: target, imageArchive: join(f.resources, 'images/dsh-runtime.tar') }
  const result = await prepareAgentResources(input)
  assert.deepEqual(result.manifest.dependencies, [])
  assert.equal(existsSync(join(target, 'dependencies')), false)
  rmSync(join(f.data, '.hep/state/asset-dependencies', f.id), { recursive: true })
  assert.equal(previewAgentPackage(input).resourceReady, true)
  assert.ok((await packAgent(input)).archive)
})

test('标准镜像缺少兼容业务依赖时拒绝准备和导出', async t => {
  const f = fixture(t)
  prepareBusinessDependency(t, f)
  for (const dependencies of [{}, { fixture: '2.0.0' }]) {
    catalog(f, dependencies)
    assert.equal(previewAgentPackage(f.input).resourceReady, true)
    const message = `fixture 的运行版本 ${dependencies.fixture ?? '缺失'} 不满足 1.0.0`
    await assert.rejects(prepareAgentResources({ ...f.input, imageArchive: join(f.resources, 'images/dsh-runtime.tar') }), { message })
    await assert.rejects(packAgent(f.input), { message })
  }
})
