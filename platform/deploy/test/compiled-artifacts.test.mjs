import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { compileProgramArtifacts } from '../compiled-artifacts.mts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-compiled-')), program = join(root, 'harness-engineering-platform'), data = join(root, 'manager-workspace/harness-engineering-platform-data'), home = join(root, 'platform-manager-dsh-home')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
  return { root, program, data, home, write }
}

test('打包端从冻结源码生成插件和扩展，记录相对输出且不携带准备机依赖链接', t => {
  const f = fixture(t)
  f.write(join(f.program, 'platform/plugin/build.mjs'), `import {mkdirSync,writeFileSync} from 'node:fs';import {dirname} from 'node:path';
for(const file of ['lib/index.js','lib/client.js','business/runtime.js','business/mcp-manager.js','../../runtime/adapters/dsh-web/lib/platform-webserver.mjs']){const target=new URL(file,import.meta.url);mkdirSync(dirname(target.pathname),{recursive:true});writeFileSync(target,'export {};\\n')}`)
  mkdirSync(join(f.program, 'platform/plugin/node_modules'))
  f.write(join(f.program, 'platform/extensions/entries.json'), JSON.stringify({ 'fixture-extension': 'platform/extensions/fixture/build.mjs' }))
  f.write(join(f.data, 'workspace.json'), JSON.stringify({ extensions: [{ id: 'fixture-extension', path: 'mcp' }] }))
  f.write(join(f.data, 'mcp/input.txt'), '冻结的数据源码')
  f.write(join(f.program, 'platform/extensions/fixture/build.mjs'), `import {mkdirSync,readFileSync,symlinkSync,writeFileSync} from 'node:fs';import {join} from 'node:path';
const output=join(process.env.HARNESS_ASSET_ROOT,'mcp/.local/build-cache/frozen-output');mkdirSync(output,{recursive:true});writeFileSync(join(output,'plugin.js'),'export default '+JSON.stringify(readFileSync(join(process.env.HARNESS_ASSET_ROOT,'mcp/input.txt'),'utf8'))+';\\n');symlinkSync(join(process.env.HARNESS_PROGRAM_ROOT,'platform/plugin/node_modules'),join(output,'node_modules'));console.log(output)`)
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
  assert.equal(readFileSync(join(output, 'plugin.js'), 'utf8'), 'export default "冻结的数据源码";\n')
  assert.equal(existsSync(join(output, 'node_modules')), false)
  assert.ok(existsSync(join(f.program, 'platform/plugin/node_modules')))
})

test('真实SOC扩展的路径查询只读启用记录，不需要编译器或源码依赖', t => {
  const f = fixture(t), source = new URL('../../../', import.meta.url)
  for (const file of ['platform/mcp/security-operations/build.mjs', 'platform/manager-home.mts', 'platform/plugin/src/manager-home.ts']) {
    const target = join(f.program, file)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(new URL(file, source), target)
  }
  const record = { id: 'security-operations-compositions', output: 'mcp/.local/build-cache/actual-output' }
  const output = join(f.data, record.output)
  f.write(join(output, 'plugin.js'), 'export default {};\n')
  f.write(join(f.home, 'profiles/harness-platform/harness-platform.sources.json'), JSON.stringify({ extensions: [record] }))
  const locate = () => spawnSync(process.execPath, [join(f.program, 'platform/mcp/security-operations/build.mjs'), '--path'], {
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
