import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createRequire } from 'node:module'
import { transformClientUrls } from '../lib/index.mjs'

const require = createRequire(new URL('../../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))

test('仅适配原生中文运行文案，保留耗时占位、英文和业务正文', () => {
  const source = `globalThis.copy = {
    'chat.deepDiving': '深度求索中',
    'chat.deepDivingFor': '深度求索中，用时 {duration} ···',
    message: '深度求索中，用时...',
    other: { 'chat.deepDiving': 'Deep diving', 'chat.deepDivingFor': 'Deep diving for {duration} ···' }
  }`
  const context = { URL, Request, document: { baseURI: 'http://fixture.local/hep/' } }
  const transformed = transformClientUrls(source)
  vm.runInNewContext(transformed, context)
  assert.equal(context.copy['chat.deepDiving'], '思考中')
  assert.equal(context.copy['chat.deepDivingFor'].replace('{duration}', '2秒'), '思考中，用时 2秒 ···')
  assert.equal(context.copy.message, '深度求索中，用时...')
  assert.equal(context.copy.other['chat.deepDiving'], 'Deep diving')
  assert.equal(context.copy.other['chat.deepDivingFor'], 'Deep diving for {duration} ···')
  assert.equal(transformClientUrls(transformed), transformed)
})

test('锁定版原生聊天制品的状态与无障碍提示共用适配后的字典', () => {
  const webRequire = createRequire(require.resolve('@deepseek-ai/dsh-web-app/package.json'))
  const source = readFileSync(webRequire.resolve('@deepseek-ai/dsh-client-ui-chat/client'), 'utf8')
  const transformed = transformClientUrls(source)
  assert.equal((source.match(/"chat.deepDiving"\s*:\s*["'`]深度求索中["'`]/g) ?? []).length, 1)
  assert.equal((source.match(/"chat.deepDivingFor"\s*:\s*["'`]深度求索中，用时 \{duration\} ···["'`]/g) ?? []).length, 1)
  assert.match(transformed, /"chat.deepDiving"\s*:\s*"思考中"/)
  assert.match(transformed, /"chat.deepDivingFor"\s*:\s*"思考中，用时 \{duration\} ···"/)
  assert.ok(!transformed.includes('深度求索中'))
  new vm.Script(transformed)
})

function execute(source, basePath = '/assistant/') {
  const calls = []
  const context = {
    URL, Request, document: { baseURI: `http://fixture.local${basePath}` },
    fetch: (input, init) => { calls.push({ kind: 'fetch', input, init }); return Promise.resolve({}) },
    Worker: class { constructor(input, options) { calls.push({ kind: 'worker', input, options }) } },
    context: { audioWorklet: { addModule(input) { calls.push({ kind: 'worklet', input }) } } },
  }
  context.window = context
  vm.runInNewContext(transformClientUrls(source), context)
  return calls
}

for (const base of ['/assistant/', '/hep/']) test(`${base} 统一处理最终请求、Worker 和 Worklet，保留外部地址和请求属性`, async () => {
  const calls = execute(`
    fetch('/api/overview?limit=2', {method:'POST',body:'payload'});
    fetch(new URL('/voice-mode/config','http://fixture.local'));
    window.fetch(new Request('http://fixture.local/api/request',{method:'POST',body:'request body'}));
    fetch('${base}api/already');
    fetch('api/relative');
    fetch('https://external.invalid/api/spec');
    fetch('/v1/models');
    new Worker('/voice-mode/kws/worker.js',{type:'classic'});
    context.audioWorklet.addModule('http://fixture.local/voice-mode/worklet.js');
    context.audioWorklet.addModule('blob:http://fixture.local/example');
  `, base)
  assert.equal(calls[0].input, `http://fixture.local${base}api/overview?limit=2`)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.body, 'payload')
  assert.equal(calls[1].input, `http://fixture.local${base}voice-mode/config`)
  assert.ok(calls[2].input instanceof Request)
  assert.equal(calls[2].input.url, `http://fixture.local${base}api/request`)
  assert.equal(calls[2].input.method, 'POST')
  assert.equal(await calls[2].input.text(), 'request body')
  assert.equal(calls[3].input, `${base}api/already`)
  assert.equal(calls[4].input, 'api/relative')
  assert.equal(calls[5].input, 'https://external.invalid/api/spec')
  assert.equal(calls[6].input, '/v1/models')
  assert.equal(calls[7].input, `http://fixture.local${base}voice-mode/kws/worker.js`)
  assert.equal(calls[7].options.type, 'classic')
  assert.equal(calls[8].input, `http://fixture.local${base}voice-mode/worklet.js`)
  assert.equal(calls[9].input, 'blob:http://fixture.local/example')
})

test('不把局部同名 fetch 当作浏览器 fetch，也不保留修改前的 sourceMappingURL', () => {
  const source = `const values=[]; function local(fetch){ fetch('/api/local') }
    local(value=>values.push(value)); fetch('/api/global');
    //# sourceMappingURL=old.js.map`
  const calls = execute(source)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].input, 'http://fixture.local/assistant/api/global')
  assert.ok(!transformClientUrls(source).includes('sourceMappingURL'))
  const shadowed = `const fetch=(url)=>url; fetch('/api/local')`
  assert.equal(transformClientUrls(shadowed), shadowed)
})

test('词法作用域延后判定，保留块外全局调用与嵌套参数', () => {
  const original = `function local() {
    function use() { fetch('/api/shadowed'); }
    var fetch = value => value;
    use();
  }
  local();
  fetch(String(new URL('/api/outer', 'http://fixture.local')));
  (() => {
    const window = { fetch: value => value };
    window.fetch('/api/also-shadowed');
  })();`
  const calls = execute(original)
  assert.deepEqual(calls.map(call => call.input), ['http://fixture.local/assistant/api/outer'])
})

for (const base of ['/hep/', '/agents/example/instances/test/']) test(`${base} 插件账号、代理与更新请求跟随站点基址，保留外部和已挂载路径`, () => {
  const calls = execute(`
    const path='/plugins/dsh-openai-codex/auth/status';
    fetch(path);
    fetch('/plugins/dsh-openai-codex/proxy/test?proxyUrl=http%3A%2F%2F127.0.0.1%3A7897', {method:'POST'});
    fetch('${base}plugins/dsh-openai-codex/auth/accounts');
    fetch('https://external.invalid/plugins/auth');
    fetch('/plugins-other/status');
    fetch('/openai-codex/update');
    fetch(new URL('/openai-codex/runtime','http://fixture.local'));
    fetch('${base}openai-codex/update');
    fetch('https://external.invalid/openai-codex/runtime');
    fetch('/openai-codex-other/runtime');
  `, base)
  assert.equal(calls[0].input, `http://fixture.local${base}plugins/dsh-openai-codex/auth/status`)
  assert.equal(calls[1].input, `http://fixture.local${base}plugins/dsh-openai-codex/proxy/test?proxyUrl=http%3A%2F%2F127.0.0.1%3A7897`)
  assert.equal(calls[1].init.method, 'POST')
  assert.equal(calls[2].input, `${base}plugins/dsh-openai-codex/auth/accounts`)
  assert.equal(calls[3].input, 'https://external.invalid/plugins/auth')
  assert.equal(calls[4].input, '/plugins-other/status')
  assert.equal(calls[5].input, `http://fixture.local${base}openai-codex/update`)
  assert.equal(calls[6].input, `http://fixture.local${base}openai-codex/runtime`)
  assert.equal(calls[7].input, `${base}openai-codex/update`)
  assert.equal(calls[8].input, 'https://external.invalid/openai-codex/runtime')
  assert.equal(calls[9].input, '/openai-codex-other/runtime')
})

test('循环与 switch 的局部绑定不阻止后续全局请求转换', () => {
  const calls = execute(`
    for (let fetch of [value=>value]) { fetch('/api/local'); }
    for (let fetch in {}) { fetch; }
    for (let fetch=0;fetch<0;fetch++) {}
    switch (1) {case 1: const fetch=value=>value; fetch('/api/case'); break;}
    fetch('/api/global');
  `)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].input, 'http://fixture.local/assistant/api/global')
})

test('保留原脚本严格模式，URL helper 不受原脚本局部变量遮蔽', () => {
  const calls = execute(`'use strict';
    const document={baseURI:'https://external.invalid/'};
    const URL=null, Request=null;
    if ((function(){return this})()!==undefined) throw new Error('strict mode lost');
    fetch('/api/global');
  `)
  assert.equal(calls[0].input, 'http://fixture.local/assistant/api/global')
})

test('业务客户端组合制品中的模块工厂共享站点基址，不依赖本机业务仓库', () => {
  const source = `
    window.__ModuleLoader__.load({id:'business-ui',factory:require=>({
      run(){const path='/api/business/summary';return fetch(path)}
    })});
    window.__ModuleLoader__.load({id:'mcp-ui',factory:require=>({
      run(){return fetch(new Request('http://fixture.local/api/mcp/resources',{method:'POST',body:'{}'}))}
    })});
    window.__ModuleLoader__.load({id:'voice-ui',factory:require=>({
      run(){new Worker('/voice-mode/kws/worker.js');return context.audioWorklet.addModule('/voice-mode/worklet.js')}
    })});`
  const transformed = transformClientUrls(source), modules = [], requests = []
  assert.notEqual(transformed, source)
  new vm.Script(transformed)
  const context = {
    URL, Request, document: { baseURI: 'http://fixture.local/agents/example/instances/test/' },
    __ModuleLoader__: { load({ factory }) { modules.push(factory(() => ({}))) } },
    fetch(input) { requests.push(input instanceof Request ? input.url : input) },
    Worker: class { constructor(input) { requests.push(input) } },
    context: { audioWorklet: { addModule(input) { requests.push(input) } } },
  }
  context.window = context
  vm.runInNewContext(transformed, context)
  modules.forEach(module => module.run())
  assert.deepEqual(requests, ['api/business/summary', 'api/mcp/resources', 'voice-mode/kws/worker.js', 'voice-mode/worklet.js']
    .map(path => 'http://fixture.local/agents/example/instances/test/' + path))
})
