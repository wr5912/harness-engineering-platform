import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { lfxCallbacks, lfxWorkflow } from '../src/mcp/lfx-runtime.ts'
import { compositionConfig, compositionVersionId, publishedCompositionService, publishCompositionVersion } from '../src/mcp/compositions.ts'
import { compositionReadonly } from '../src/mcp/definition.ts'

const context = () => ({ signal: new AbortController().signal, runId: 'test', nodeId: 'root', shared: { connection_fingerprints: { soc: 'fixed' } }, call: call => call(), progress() {} })

test('LFX服务禁用用户site，同名用户包不能覆盖运行资源且不改通用Python环境', async t => {
  const root = mkdtempSync(join(tmpdir(), 'lfx-user-site-'))
  const keys = ['HEP_LFX_PYTHON', 'PYTHONUSERBASE', 'PYTHONNOUSERSITE']
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  t.after(() => {
    for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    rmSync(root, { recursive: true, force: true })
  })
  const clean = { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined }
  const info = spawnSync(process.env.HEP_PYTHON || 'python3', ['-c', 'import json,os,sys; print(json.dumps({"python":os.path.realpath(sys._base_executable),"version":"%d.%d"%sys.version_info[:2]}))'], { encoding: 'utf8', env: clean })
  assert.equal(info.status, 0, info.stderr)
  const base = JSON.parse(info.stdout), user = join(root, 'user'), bundled = join(root, 'resources/site')
  const userSite = join(user, 'lib', `python${base.version}`, 'site-packages')
  for (const directory of [userSite, bundled]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(userSite, 'hep_lfx_site_probe.py'), 'VALUE = "user"\n')
  writeFileSync(join(bundled, 'hep_lfx_site_probe.py'), 'VALUE = "bundled"\n')
  const report = join(root, 'probe.json'), probe = join(root, 'probe.py')
  writeFileSync(probe, `import json,site,sys\nsys.path.append(${JSON.stringify(bundled)})\nimport hep_lfx_site_probe\nvalue={"value":hep_lfx_site_probe.VALUE,"user_site":site.ENABLE_USER_SITE}\nwith open(${JSON.stringify(report)},"w") as output: json.dump(value,output)\nprint(json.dumps(value))\n`)
  const baseline = spawnSync(base.python, [probe], { encoding: 'utf8', env: { ...clean, PYTHONUSERBASE: user, PYTHONNOUSERSITE: '0' } })
  assert.equal(baseline.status, 0, baseline.stderr)
  assert.deepEqual(JSON.parse(baseline.stdout), { value: 'user', user_site: true })
  const wrapper = join(root, 'python-probe')
  writeFileSync(wrapper, `#!${process.execPath}\nconst result=require('node:child_process').spawnSync(${JSON.stringify(base.python)},[${JSON.stringify(probe)}],{stdio:'inherit',env:process.env});process.exit(result.status??1)\n`, { mode: 0o755 })
  process.env.HEP_LFX_PYTHON = wrapper
  process.env.PYTHONUSERBASE = user
  process.env.PYTHONNOUSERSITE = '0'
  const workflow = lfxWorkflow(root, 'probe', {}, async () => undefined)
  await assert.rejects(workflow.execute({}, { engine: 'lfx' }, { shared: { lfxBundle: {} } }), /LFX 进程已退出/)
  assert.deepEqual(JSON.parse(readFileSync(report, 'utf8')), { value: 'bundled', user_site: false })
  assert.equal(process.env.PYTHONNOUSERSITE, '0')
  const after = spawnSync(base.python, [probe], { encoding: 'utf8', env: { ...clean, PYTHONUSERBASE: user, PYTHONNOUSERSITE: '0' } })
  assert.equal(after.status, 0, after.stderr)
  assert.deepEqual(JSON.parse(after.stdout), { value: 'user', user_site: true })
})

test('写入工作流的只读声明保存在固定版本及公开目录，原有巡检保持只读', () => {
  const read = compositionConfig({ kind: 'workflow', workflow: 'check', toolName: 'check', title: '检查', description: '' })
  const write = compositionConfig({ ...read, readonly: false })
  assert.equal(compositionReadonly(read), true)
  assert.equal(compositionReadonly(write), false)
  assert.notEqual(compositionVersionId(read), compositionVersionId(write))
  const entry = { id: 'check' }; publishCompositionVersion(entry, write)
  const service = publishedCompositionService({ compositions: [entry] })
  assert.equal(compositionReadonly(service.publishedTools[0]), false)
  assert.ok(service.builtinTools.every(compositionReadonly))
  assert.throws(() => compositionConfig({ ...write, readonly: 'false' }), /只读声明/)
})

test('写入失去回执不重试，相同参数的独立调用不合并，轮询读取新状态', async () => {
  let writes = 0, reads = 0
  const callback = lfxCallbacks({ connections: { soc: 'soc' } }, context(), async (connection, operation, args, signal, fingerprint) => {
    assert.equal(connection, 'soc'); assert.equal(fingerprint, 'fixed'); assert.equal(signal.aborted, false)
    if (operation === 'submit') { writes++; throw new Error('ECONNRESET') }
    return { state: ++reads }
  })
  const invoke = operation => callback({ action: 'invoke', connection: 'soc', operation, arguments: { id: 1 } })
  await assert.rejects(invoke('submit'), /ECONNRESET/)
  assert.equal(writes, 1)
  await assert.rejects(invoke('submit'), /ECONNRESET/)
  assert.equal(writes, 2)
  assert.deepEqual(await invoke('status'), { state: 1 })
  assert.deepEqual(await invoke('status'), { state: 2 })
  await assert.rejects(callback({ action: 'invoke', connection: 'other' }), /未绑定/)
  assert.equal(writes, 2)
})

test('TypeScript 组件按冻结模块与节点派发，等待组件不会占用上游并发额度', async () => {
  const ctx = context(), events = []
  ctx.progress = function (value) { events.push({ node: this.nodeId, value }) }
  const callback = lfxCallbacks({ connections: {} }, ctx, async () => assert.fail('不应调用上游'), {
    frozen: { echo: async (input, config, current) => { current.progress.call(current, { result: input }); return { ...input, node: current.nodeId } } },
  })
  assert.deepEqual(await callback({ action: 'component', module_digest: 'frozen', name: 'echo', node_id: 'root/child/step', input: { ok: true } }), { ok: true, node: 'root/child/step' })
  assert.deepEqual(events, [{ node: 'root/child/step', value: { result: { ok: true } } }])
  await assert.rejects(callback({ action: 'component', module_digest: 'changed', name: 'echo', node_id: 'root' }), /冻结包/)
  await assert.rejects(callback({ action: 'component', module_digest: 'frozen', name: 'missing', node_id: 'root' }), /冻结包/)
  await assert.rejects(callback({ action: 'component', module_digest: 'frozen', name: 'toString', node_id: 'root' }), /冻结包/)
})
