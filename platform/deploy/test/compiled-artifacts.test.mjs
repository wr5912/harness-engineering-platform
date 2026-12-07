import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { compileProgramArtifacts } from '../compiled-artifacts.mts'
import { resolveWorkspaceExtensionEntry } from '../../extensions/entries.mts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-compiled-')), program = join(root, 'harness-engineering-platform'), data = join(root, 'manager-workspace/harness-engineering-platform-data'), home = join(root, 'platform-manager-dsh-home')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
  return { root, program, data, home, write }
}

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
})

test('打包端从冻结源码生成插件和扩展，记录相对输出且不携带准备机依赖链接', async t => {
  const f = fixture(t)
  f.write(join(f.program, 'platform/plugin/build.mjs'), `import {mkdirSync,writeFileSync} from 'node:fs';import {dirname} from 'node:path';
for(const file of ['lib/index.js','lib/context.js', 'lib/assets.js', 'lib/instances.js', 'lib/delivery.js', 'lib/sdk.js', 'lib/feedback.js','lib/persistence-postgres.js','lib/compute-variants.js', 'lib/engineering.js','lib/client.js','lib/mcp.js','lib/gateway.js','lib/business-control.js', 'lib/identity-local.js', 'lib/assessment-local.js', 'lib/policy-local.js', 'lib/identity-http.js', 'lib/assessment-http.js', 'lib/policy-http.js',
 'lib/evaluation.js','lib/assistant-tools.js','lib/branding.js', 'lib/database-browser.js','business/runtime.js','business/mcp-manager.js',
  'business/host/package.json', 'business/host/dist/runtime.js', 'business/feedback/package.json', 'business/feedback/dist/runtime.js', 'business/feedback/dist/client.js', 'business/control/package.json', 'business/control/dist/runtime.js', 'business/control/dist/dsh-adapter.js', 'business/control/dist/contracts.js', 'business/control/dist/core.js',
 'lib/native-mcp/index.mjs','lib/native-mcp/client.js','lib/native-mcp/package.json',
 '../../runtime/adapters/dsh-web/lib/platform-webserver.mjs']){const target=new URL(file,import.meta.url);mkdirSync(dirname(target.pathname),{recursive:true});writeFileSync(target,'export {};\\n')}`)
  mkdirSync(join(f.program, 'platform/plugin/node_modules'))
  f.write(join(f.program, 'platform/extensions/entries.json'), JSON.stringify({ 'fixture-extension': 'platform/extensions/fixture/build.mjs' }))
  const advice = 'export const label = "固定离线报告"'
  const specifier = '@hep-extension/report-advice'
  const moduleSource = new URL('../../extensions/business-module.mts', import.meta.url).href
  const binding = { source: 'business:sample-agent', package: 'dsh/managed/report', export: './advice',
    sha256: createHash('sha256').update(advice).digest('hex') }
  f.write(join(f.root, 'manager-workspace/business-agents/agents/sample-agent/dsh/managed/report/package.json'),
    JSON.stringify({ exports: { './advice': './advice.mjs' } }))
  f.write(join(f.root, 'manager-workspace/business-agents/agents/sample-agent/dsh/managed/report/advice.mjs'), advice)
  f.write(join(f.data, 'workspace.json'), JSON.stringify({ extensions: [
    { id: 'fixture-extension', path: 'mcp', imports: { [specifier]: binding } },
  ] }))
  f.write(join(f.data, 'mcp/input.txt'), '冻结的数据源码')
  f.write(join(f.program, 'platform/extensions/fixture/build.mjs'), `import {mkdirSync,readFileSync,symlinkSync,writeFileSync} from 'node:fs';import {join} from 'node:path';
import {businessModule} from ${JSON.stringify(moduleSource)};
const registered=businessModule(process.env.HARNESS_ASSET_ROOT,${JSON.stringify(specifier)});
const output=join(process.env.HARNESS_ASSET_ROOT,'mcp/.local/build-cache/frozen-output');mkdirSync(output,{recursive:true});writeFileSync(join(output,'plugin.js'),readFileSync(registered.file,'utf8')+';'+ 'export default '+JSON.stringify(readFileSync(join(process.env.HARNESS_ASSET_ROOT,'mcp/input.txt'),'utf8'))+';\\n');symlinkSync(join(process.env.HARNESS_PROGRAM_ROOT,'platform/plugin/node_modules'),join(output,'node_modules'));console.log(output)`)
  const previousMask = process.umask(0o077)
  let outputs
  try { outputs = compileProgramArtifacts(f.program, f.data) }
  finally { process.umask(previousMask) }
  assert.deepEqual(outputs, [{ id: 'fixture-extension', output: 'mcp/.local/build-cache/frozen-output' }])
  for (const path of ['platform/plugin/lib', 'platform/plugin/business', 'runtime/adapters/dsh-web/lib']) {
    assert.equal(statSync(join(f.program, path)).mode & 0o777, 0o755)
  }
  assert.equal(statSync(join(f.program, 'platform/plugin/business/runtime.js')).mode & 0o777, 0o644)
  const output = join(f.data, outputs[0].output)
  const extension = await import(pathToFileURL(join(output, 'plugin.js')).href)
  assert.equal(extension.default, '冻结的数据源码')
  assert.equal(extension.label, '固定离线报告')
  assert.equal(existsSync(join(output, 'node_modules')), false)
  assert.ok(existsSync(join(f.program, 'platform/plugin/node_modules')))
})

test('真实SOC扩展的路径查询只读启用记录，不需要编译器或源码依赖', t => {
  const f = fixture(t)
  const record = { id: 'security-operations-compositions', output: 'mcp/.local/build-cache/actual-output' }
  const output = join(f.data, record.output)
  f.write(join(output, 'plugin.js'), 'export default {};\n')
  f.write(join(f.home, 'profiles/harness-platform/harness-platform.sources.json'), JSON.stringify({ extensions: [record] }))
  const builder = join(f.data, 'mcp/extensions/security-operations/build.mjs')
  f.write(builder, `import { readFile } from 'node:fs/promises'; import { join, resolve, relative } from 'node:path';
const sources = JSON.parse(await readFile(join(process.env.HARNESS_MANAGER_DSH_HOME, 'profiles/harness-platform/harness-platform.sources.json'), 'utf8'));
const record = (sources.extensions ?? []).find(item => item?.id === 'security-operations-compositions');
if (!record?.output) throw new Error('missing extension record');
const output = resolve(process.env.HARNESS_ASSET_ROOT, record.output);
if (!output.startsWith(resolve(process.env.HARNESS_ASSET_ROOT) + '/') || !output.endsWith('/mcp/.local/build-cache/actual-output')) throw new Error('invalid output');
if (process.argv.includes('--path')) { await import('node:fs/promises').then(fs => fs.access(join(output, 'plugin.js'))); process.stdout.write(output + '\\n'); }
else process.stdout.write(output + '\\n');`)
  const locate = () => spawnSync(process.execPath, [builder, '--path'], {
    encoding: 'utf8', env: { ...process.env, HARNESS_PROGRAM_ROOT: f.program, HARNESS_ASSET_ROOT: f.data, HARNESS_MANAGER_DSH_HOME: f.home },
  })
  const result = locate()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), output)
  assert.equal(existsSync(join(f.program, 'platform/plugin/node_modules')), false)
  assert.equal(existsSync(join(f.data, 'mcp/compositions.json')), false)
  rmSync(join(output, 'plugin.js'))
  const missing = locate()
  assert.notEqual(missing.status, 0)
  assert.ok(missing.stderr.includes('plugin.js'))
})
