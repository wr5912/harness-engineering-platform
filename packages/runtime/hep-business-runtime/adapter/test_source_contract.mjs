import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../tests/support/business-workspace.mjs'
import { currentHarnessContractPath } from '@harness-engineering-platform/hep-assets/business-asset-contract'
import { businessArtifactStoreDirectory } from '@harness-engineering-platform/hep-deploy/agent-artifacts'
import { resolveSource } from './source-contract.mts'
import { standardImage } from './image-identity.mts'
import { switchedSource } from './managed-instance-switch-input.mts'

const businessContractOwner = process.env.HARNESS_BUSINESS_AGENTS_ROOT
  ?? fileURLToPath(new URL('../../../../../manager-workspace/business-agents/', import.meta.url))
isolateBusinessEnvironment(test)

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-source-contract-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

for (const selector of ['experiment:EXP-example-001', 'EXP-example-001', 'candidate:old']) {
  test(`退役来源 ${selector} 在查询工作区前被拒绝`, t => {
    const repo = join(directory(t), 'absent-data')
    assert.throws(() => resolveSource(selector, { repo }), /legacy source|source selector/)
  })
}

test('镜像切换从现有实例登记拒绝旧来源', t => {
  const repo = join(directory(t), 'absent-data')
  assert.throws(() => switchedSource(repo, { source_id: 'experiment:EXP-example-001' }), /incompatible legacy source/)
})

test('业务来源要求声明独立业务仓，不读取旧数据目录或未配置的同级仓', t => {
  const root = directory(t), repo = join(root, 'data')
  for (const location of [repo, join(root, 'business-agents')]) {
    const agent = join(location, 'agents/example')
    mkdirSync(agent, { recursive: true })
    writeFileSync(join(agent, 'evaluation.md'), '# 历史评测\n')
  }
  const resolve = () => resolveSource('business:example', { repo })
  assert.throws(resolve, /未配置可用的业务智能体仓库/)
  process.env.HARNESS_BUSINESS_AGENTS_ROOT = repo
  assert.throws(resolve, /业务智能体仓库必须独立于数据仓库/)
})

test('已声明业务仓的评测文件不能替代 Harness 描述', t => {
  const repo = directory(t), { agent, source } = createBusinessRepository(repo)
  rmSync(join(agent, 'harness.yaml'))
  writeFileSync(join(agent, 'evaluation.md'), '# 缺少 Harness 的评测\n')
  assert.throws(() => resolveSource(source, { repo }), /harness\.yaml/)
})

test('声明的 managed patch 拒绝符号链接', t => {
  const repo = directory(t), { agent, source } = createBusinessRepository(repo)
  const external = join(repo, 'external.patch.yml')
  writeFileSync(external, '[]\n')
  const manifest = join(agent, 'harness.yaml')
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('main.patch.yml', 'linked.patch.yml'))
  symlinkSync(external, join(agent, 'dsh/managed/linked.patch.yml'))
  assert.throws(() => resolveSource(source, { repo }), /source file/)
})

test('声明的 managed patch 有第二个硬链接时拒绝加载', t => {
  const repo = directory(t), { agent, source } = createBusinessRepository(repo)
  const managed = join(agent, 'dsh/managed')
  linkSync(join(managed, 'main.patch.yml'), join(managed, 'shared.patch.yml'))
  assert.throws(() => resolveSource(source, { repo }), /source file/)
})

test('固定原生业务来源从摘要制品库核对 Preset 的插件入口', t => {
  const repo = directory(t), { agent, business, git, source } = createBusinessRepository(repo)
  const put = (path, content) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content))
  }
  const profile = 'dsh-home/profiles/web', bundle = `${profile}/harness-bundle`, plugins = `${bundle}/plugins`
  const output = 'locked-helper.mjs', module = `${plugins}/${output}`, checksums = `${plugins}/SHA256SUMS`
  const bytes = 'export const name = "fixed-fixture"\n'
  const digest = createHash('sha256').update(bytes).digest('hex')
  const name = '@fixture/alpha'
  rmSync(join(agent, 'dsh'), { recursive: true })
  put(join(business, currentHarnessContractPath), readFileSync(join(businessContractOwner, currentHarnessContractPath)))
  put(join(agent, 'harness.yaml'), { schema_version: '3.0', agent: { id: 'alpha' },
    loadable_assets: { home: 'dsh-home', profile: 'web', preset_id: 'alpha' } })
  put(join(agent, 'dsh-home/AGENTS.md'), '# 固定测试角色\n')
  put(join(agent, profile, 'package.json'), { dependencies: { [name]: 'link:./harness-bundle' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name] } } })
  put(join(agent, profile, 'cordis.patch.yml'), '[]\n')
  put(join(agent, bundle, 'package.json'), { name, dsh: { bundle: { patch: './cordis.patch.yml' } } })
  put(join(agent, bundle, 'cordis.patch.yml'), [{ name: 'cordis:include', config: { path: './presets/alpha/agent.cordis.yml' } }])
  put(join(agent, bundle, 'presets/alpha/agent.cordis.yml'), [{ name: '@deepseek-ai/dsh-agent-preset', config: {
    id: 'alpha', plugins: [{ name: '/var/lib/dsh/' + module.slice('dsh-home/'.length) }],
  } }])
  put(join(agent, plugins, 'artifacts.json'), { schemaVersion: 1, groups: [{ checksums, files: [output] }] })
  put(join(agent, checksums), `${digest}  ${output}\n`)
  git(['add', '.'])
  git(['commit', '-m', '固定原生装配与制品摘要'])
  const commit = git(['rev-parse', 'HEAD'])
  const resolve = () => resolveSource(`${source}@${commit}`, { repo, sourceRef: `git:${commit}` })
  const artifact = join(repo, businessArtifactStoreDirectory, digest)
  put(artifact, bytes)

  const contract = resolve()
  assert.equal(contract.source_ref, `git:${commit}`)
  assert.equal(existsSync(join(contract.reference_root, module)), false)
  assert.equal(existsSync(join(agent, module)), false)
  put(artifact, '另一个版本')
  assert.throws(resolve, /业务制品摘要不符/)
  rmSync(artifact)
  assert.throws(resolve, /业务制品缺失/)
})

function nativeImage(host, arch) {
  const moduleUrl = new URL('./image-identity.mts', import.meta.url).href
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { standardImage } from ${JSON.stringify(moduleUrl)}
    const [platform, arch] = process.argv.slice(1)
    Object.defineProperties(process, { platform: { value: platform }, arch: { value: arch } })
    try { console.log(JSON.stringify(standardImage())) }
    catch (error) { console.error(error.message); process.exitCode = 1 }
  `, host, arch], { encoding: 'utf8', timeout: 15_000 })
}

test('Linux 原生架构和同平台显式锁定镜像一致，AMD64 与 ARM64 的指纹不同', () => {
  const images = [['x64', 'amd64'], ['arm64', 'arm64']].map(([arch, target]) => {
    const result = nativeImage('linux', arch)
    assert.equal(result.status, 0, result.stderr)
    const image = JSON.parse(result.stdout)
    assert.equal(image.platform, `linux/${target}`)
    assert.match(image.local_image_tag, new RegExp(`-${target}-[0-9a-f]{12}$`))
    assert.deepEqual(image, standardImage({ platform: image.platform }))
    return image
  })
  assert.notEqual(images[0].build_fingerprint, images[1].build_fingerprint)
})

for (const [host, arch] of [['linux', 'riscv64'], ['darwin', 'arm64'], ['win32', 'x64']]) {
  test(`镜像分派拒绝非支持的宿主 ${host}/${arch}`, () => {
    const result = nativeImage(host, arch)
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /unsupported DSH image host/)
  })
}
