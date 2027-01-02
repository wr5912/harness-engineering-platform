import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { compileProgramArtifacts, verifyBundledRuntimeEntrypoints } from '../compiled-artifacts.mts'
import { resolveWorkspaceExtensionEntry } from '../extensions/entries.mts'
import { linkNativeManagementPackagePeers } from '../profile/native-package-links.mts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-compiled-')), program = join(root, 'harness-engineering-platform'), data = join(root, 'manager-workspace/harness-engineering-platform-data'), home = join(root, 'platform-manager-dsh-home')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
  return { root, program, data, home, write }
}

test('随包宿主入口使用运行包锁定依赖，拒绝从发行目录外解析', t => {
  const f = fixture(t)
  const deploy = join(f.program, 'packages/tooling/hep-deploy')
  const directory = 'packages/runtime/hep-business-runtime', runtime = join(f.program, directory)
  const pkg = '@harness-engineering-platform/hep-business-runtime'
  f.write(join(deploy, 'platform-support/plugin/catalog.json'), JSON.stringify({ packages: { [pkg]: directory },
    nodes: [{ id: 'R01', name: 'hep-business-runtime', package: pkg, source: directory + '/src/index.ts', output: directory + '/lib/index.js' }],
  }))
  f.write(join(runtime, 'package.json'), JSON.stringify({ name: pkg, version: '0.1.0', dependencies: { 'js-yaml': '4.3.2' },
    peerDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.1' } }))
  const dependency = { name: 'js-yaml', version: '4.3.2', type: 'module', exports: './index.js' }
  for (const root of [f.root, join(deploy, 'platform-support/plugin')]) {
    f.write(join(root, 'node_modules/js-yaml/package.json'), JSON.stringify(dependency))
    f.write(join(root, 'node_modules/js-yaml/index.js'), 'export const load = () => ({})')
  }
  f.write(join(runtime, 'adapter/standalone/native-wiring.mts'), "import { load } from 'js-yaml'; export const parsed = load()")
  f.write(join(deploy, 'runtime-image.mts'), "export { parsed } from '../../runtime/hep-business-runtime/adapter/standalone/native-wiring.mts'")
  f.write(join(deploy, 'platform-lifecycle.mts'), 'export {}')
  f.write(join(deploy, 'agent/pack.mts'), 'export {}')

  assert.throws(() => verifyBundledRuntimeEntrypoints(f.program), /安装包运行依赖超出发行目录：js-yaml/)
  linkNativeManagementPackagePeers(f.program)
  assert.ok(existsSync(join(runtime, 'node_modules/js-yaml/package.json')))
  assert.ok(!existsSync(join(runtime, 'node_modules/@deepseek-ai/dsh-agent')))
  verifyBundledRuntimeEntrypoints(f.program)
})

test('工作区扩展可声明数据根内入口，未声明时继续使用平台入口', t => {
  const f = fixture(t)
  f.write(join(f.program, 'platform/extensions/entries.json'), JSON.stringify({ legacy: 'platform/extensions/legacy/build.mjs' }))
  f.write(join(f.data, 'mcp/extensions/data/build.mjs'), 'export {}\n')
  assert.equal(resolveWorkspaceExtensionEntry(f.program, f.data, { id: 'data', entry: 'mcp/extensions/data/build.mjs' }),
    join(f.data, 'mcp/extensions/data/build.mjs'))
  assert.equal(resolveWorkspaceExtensionEntry(f.program, f.data, { id: 'legacy' }),
    join(f.program, 'platform/extensions/legacy/build.mjs'))
  assert.throws(() => resolveWorkspaceExtensionEntry(f.program, f.data, { id: 'escape', entry: '../outside/build.mjs' }), /路径无效/)
  assert.throws(() => resolveWorkspaceExtensionEntry(f.program, f.data, { id: 'absolute', entry: '/tmp/build.mjs' }), /数据根内的相对路径/)
  const outside = join(f.program, 'outside.mjs')
  f.write(outside, 'export {}\n')
  symlinkSync(outside, join(f.data, 'mcp/extensions/data/escape.mjs'))
  assert.throws(() => resolveWorkspaceExtensionEntry(f.program, f.data, { id: 'escape', entry: 'mcp/extensions/data/escape.mjs' }), /超出数据根/)
})

test('当前程序要求数据扩展入口，历史登记限于其程序根', t => {
  const f = fixture(t)
  f.write(join(f.program, 'package.json'), '{}')
  f.write(join(f.data, 'workspace.json'), '{}')
  const resolveLegacy = () => resolveWorkspaceExtensionEntry(f.program, f.data, { id: 'fixture' })
  assert.throws(resolveLegacy, /必须声明数据根内的 entry/)

  const registry = join(f.program, 'platform/extensions/entries.json')
  f.write(registry, JSON.stringify({ fixture: '../external/build.mjs' }))
  assert.throws(resolveLegacy, /路径无效/)

  const outside = join(f.data, 'outside.mjs')
  f.write(outside, 'export {}')
  symlinkSync(outside, join(dirname(registry), 'redirect.mjs'))
  f.write(registry, JSON.stringify({ fixture: 'platform/extensions/redirect.mjs' }))
  assert.throws(resolveLegacy, /超出程序根/)

  f.write(registry, '{}')
  assert.equal(resolveLegacy(), join(f.program, 'platform/extensions/fixture/build.mjs'))
})

test('打包端从冻结源码生成插件和扩展，记录相对输出且不携带准备机依赖链接', async t => {
  const f = fixture(t)
  const directory = 'packages/host/hep-branding', outputPath = directory + '/lib/index.js'
  const pkg = '@harness-engineering-platform/hep-branding', source = directory + '/src/index.ts'
  f.write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), JSON.stringify({
    packages: { [pkg]: directory }, nodes: [{ id: 'H13', name: 'hep-branding', package: pkg, source, output: outputPath }],
  }))
  f.write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), JSON.stringify({ exports: { './host-context': './lib/support-host-context.js' } }))
  f.write(join(f.program, 'packages/tooling/hep-deploy/package.json'), JSON.stringify({
    exports: { './platform-bundles': './build/platform-bundles.mts' },
  }))
  f.write(join(f.program, directory, 'package.json'), '{"type":"module"}')
  f.write(join(f.program, source), 'export const feature = "branding"')
  f.write(join(f.program, 'packages/tooling/hep-deploy/build/platform-bundles.mts'), `import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';import {dirname} from 'node:path';
const program = new URL('../../../../', import.meta.url);
const plugin = new URL('packages/tooling/hep-deploy/platform-support/plugin/', program);
for(const file of ['lib/composition-source-index.json', 'lib/support-host-context.js', 'business/mcp-manager.js',
 'lib/native-mcp/index.mjs','lib/native-mcp/client.js','lib/native-mcp/package.json',
 '../../../../../apps/web/dsh-adapter/lib/platform-webserver.mjs']){const target=new URL(file,plugin);mkdirSync(dirname(target.pathname),{recursive:true});writeFileSync(target,'export {};\\n')}
const source = new URL('${source}', program);
const branding = new URL('${outputPath}', program);
if (existsSync(source)) { mkdirSync(dirname(branding.pathname), {recursive:true}); writeFileSync(branding, readFileSync(source)); }`)
  mkdirSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'))
  f.write(join(f.program, 'platform/extensions/entries.json'), JSON.stringify({ 'fixture-extension': 'platform/extensions/fixture/build.mjs' }))
  const advice = 'export const label = "固定离线报告"'
  const specifier = '@hep-extension/report-advice'
  const moduleSource = new URL('../../../host/hep-assets/contracts/business-module.ts', import.meta.url).href
  const businessAgent = join(f.root, 'manager-workspace/business-agents/agents/sample-agent')
  const packagePath = 'dsh-home/profiles/web/harness-bundle/plugins/report'
  const binding = { source: 'business:sample-agent', package: packagePath, export: './advice',
    sha256: createHash('sha256').update(advice).digest('hex') }
  f.write(join(businessAgent, 'harness.yaml'), "schema_version: '3.0'\nagent: {id: sample-agent}\nloadable_assets: {home: dsh-home, profile: web, preset_id: sample-agent}\n")
  f.write(join(businessAgent, packagePath, 'package.json'),
    JSON.stringify({ exports: { './advice': './advice.mjs' } }))
  f.write(join(businessAgent, packagePath, 'advice.mjs'), advice)
  f.write(join(f.data, 'workspace.json'), JSON.stringify({ extensions: [
    { id: 'fixture-extension', path: 'mcp', imports: { [specifier]: binding } },
  ] }))
  f.write(join(f.data, 'mcp/input.txt'), '冻结的数据源码')
  f.write(join(f.program, 'platform/extensions/fixture/build.mjs'), `import {mkdirSync,readFileSync,symlinkSync,writeFileSync} from 'node:fs';import {join} from 'node:path';
import {businessModule} from ${JSON.stringify(moduleSource)};
const registered=businessModule(process.env.HARNESS_ASSET_ROOT,${JSON.stringify(specifier)});
const output=join(process.env.HARNESS_ASSET_ROOT,'.hep/state/mcp/build-cache/frozen-output');mkdirSync(output,{recursive:true});writeFileSync(join(output,'plugin.js'),readFileSync(registered.file,'utf8')+';'+ 'export default '+JSON.stringify(readFileSync(join(process.env.HARNESS_ASSET_ROOT,'mcp/input.txt'),'utf8'))+';\\n');symlinkSync(join(process.env.HARNESS_PROGRAM_ROOT,'packages/tooling/hep-deploy/platform-support/plugin/node_modules'),join(output,'node_modules'));console.log(output)`)
  const previousMask = process.umask(0o077)
  let outputs
  try { outputs = compileProgramArtifacts(f.program, f.data) }
  finally { process.umask(previousMask) }
  assert.deepEqual(outputs, [{ id: 'fixture-extension', output: '.hep/state/mcp/build-cache/frozen-output' }])
  for (const path of ['packages/tooling/hep-deploy/platform-support/plugin/lib', 'packages/tooling/hep-deploy/platform-support/plugin/business', 'apps/web/dsh-adapter/lib', directory + '/lib']) {
    assert.equal(statSync(join(f.program, path)).mode & 0o777, 0o755)
  }
  assert.equal(statSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/business/mcp-manager.js')).mode & 0o777, 0o644)
  const output = join(f.data, outputs[0].output)
  const extension = await import(pathToFileURL(join(output, 'plugin.js')).href)
  assert.equal(extension.default, '冻结的数据源码')
  assert.equal(extension.label, '固定离线报告')
  assert.equal(existsSync(join(output, 'node_modules')), false)
  assert.ok(existsSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')))
  const branding = await import(pathToFileURL(join(f.program, outputPath)).href)
  assert.equal(branding.feature, 'branding')
  assert.equal(statSync(join(f.program, outputPath)).mode & 0o777, 0o644)
  const obsolete = join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/client.js')
  f.write(obsolete, 'export {}\n')
  assert.throws(() => compileProgramArtifacts(f.program, f.data), /携带退役插件制品.*lib\/client\.js/)
  rmSync(obsolete)
  rmSync(join(f.program, outputPath))
  rmSync(join(f.program, source))
  assert.throws(() => compileProgramArtifacts(f.program, f.data), /未生成运行制品：packages\/host\/hep-branding\/lib\/index\.js/)
})

test('真实SOC扩展的路径查询只读启用记录，不需要编译器或源码依赖', t => {
  const f = fixture(t)
  const record = { id: 'security-operations-compositions', output: '.hep/state/mcp/build-cache/actual-output' }
  const output = join(f.data, record.output)
  f.write(join(output, 'plugin.js'), 'export default {};\n')
  f.write(join(f.home, 'profiles/harness-platform/harness-platform.sources.json'), JSON.stringify({ extensions: [record] }))
  const builder = join(f.data, 'mcp/extensions/security-operations/build.mjs')
  f.write(builder, `import { readFile } from 'node:fs/promises'; import { join, resolve, relative } from 'node:path';
const sources = JSON.parse(await readFile(join(process.env.HARNESS_MANAGER_DSH_HOME, 'profiles/harness-platform/harness-platform.sources.json'), 'utf8'));
const record = (sources.extensions ?? []).find(item => item?.id === 'security-operations-compositions');
if (!record?.output) throw new Error('missing extension record');
const output = resolve(process.env.HARNESS_ASSET_ROOT, record.output);
if (!output.startsWith(resolve(process.env.HARNESS_ASSET_ROOT) + '/') || !output.endsWith('/.hep/state/mcp/build-cache/actual-output')) throw new Error('invalid output');
if (process.argv.includes('--path')) { await import('node:fs/promises').then(fs => fs.access(join(output, 'plugin.js'))); process.stdout.write(output + '\\n'); }
else process.stdout.write(output + '\\n');`)
  const locate = () => spawnSync(process.execPath, [builder, '--path'], {
    encoding: 'utf8', env: { ...process.env, HARNESS_PROGRAM_ROOT: f.program, HARNESS_ASSET_ROOT: f.data, HARNESS_MANAGER_DSH_HOME: f.home },
  })
  const result = locate()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), output)
  assert.equal(existsSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')), false)
  assert.equal(existsSync(join(f.data, 'mcp/compositions.json')), false)
  rmSync(join(output, 'plugin.js'))
  const missing = locate()
  assert.notEqual(missing.status, 0)
  assert.ok(missing.stderr.includes('plugin.js'))
})
