import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeProfileManifest, renderProfile } from '../profile/rendered-profile.mts'

test('Profile 渲染保留模板结尾与旧版的 JSON 路径转义字节', () => {
  const placeholder = '{{HARNESS_PLATFORM_WEBSERVER}}'
  const webserverPath = '/部署/带空格😀 "引用"/$&/\\path'
  const escaped = String.raw`"/\u90e8\u7f72/\u5e26\u7a7a\u683c\ud83d\ude00 \"\u5f15\u7528\"/$&/\\path"`
  const templates = {
    'package.json': `[${placeholder}]`,
    'cordis.patch.yml': `- name: ${placeholder}\n  config: {fallback: ${placeholder}}\n`,
    'pnpm-workspace.yaml': 'packages: []\n',
  }
  assert.deepEqual(renderProfile({ templates, webserverPath, extensions: [], knowledgeIndex: null }), {
    'package.json': `[${escaped}]`,
    'harness-platform.patch.yml': `- name: ${escaped}\n  config: {fallback: ${escaped}}\n`,
    'pnpm-workspace.yaml': templates['pnpm-workspace.yaml'],
  })
})

const profileTemplate = '{"name":"platform","private":true,"dsh":{"profile":{"patchReload":"startup","bundles":["base","web"]}}}'

test('Profile 合并保留扩展配置的大整数、属性顺序和原生登记', () => {
  const source = String.raw`{"metadata":{"10":900719925474099312345,"2":-123456789012345678901,
    "__proto__":{"counter":1.0},"_10":"内含 \"字段\": 123"},"dependencies":{"disabled":"1.2.3"},
    "dsh":{"profile":{"bundles":["web","extra","extra"],"compatibility":{"local":true}}},"name":"user","private":false}`
  assert.equal(mergeProfileManifest(source, profileTemplate), String.raw`{
  "metadata": {
    "10": 900719925474099312345,
    "2": -123456789012345678901,
    "__proto__": {
      "counter": 1.0
    },
    "_10": "内含 \"字段\": 123"
  },
  "dependencies": {
    "disabled": "1.2.3"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "base",
        "web",
        "extra"
      ],
      "compatibility": {
        "local": true
      },
      "patchReload": "startup"
    }
  },
  "name": "platform",
  "private": true
}
`)
})

test('Profile 完整渲染为新建清单应用默认字段，非请求模式保留模板字节', () => {
  const input = {
    templates: { 'package.json': profileTemplate, 'cordis.patch.yml': '[]\n', 'pnpm-workspace.yaml': 'packages: []\n' },
    webserverPath: '/web.mjs', extensions: [], knowledgeIndex: null,
  }
  const rendered = renderProfile({ ...input, manifestSource: null })
  assert.deepEqual(JSON.parse(rendered['package.json']).dependencies, {})
  assert.equal(renderProfile(input)['package.json'], profileTemplate)
})

test('Profile 合并按既有清单边界拒绝 JSON、对象及 bundles 形状错误', () => {
  for (const [source, field] of [
    ['{', 'package.json 格式无效'],
    ['[]', 'package.json 必须是对象'],
    ['{"dsh":null}', 'dsh 必须是对象'],
    ['{"dsh":{"profile":[]}}', 'dsh.profile 必须是对象'],
    ['{"dsh":{"profile":{"bundles":[null]}}}', 'bundles 必须是字符串列表'],
    ['{"dsh":{"profile":{"bundles":"plugin"}}}', 'bundles 必须是字符串列表'],
  ]) {
    assert.throws(() => mergeProfileManifest(source, profileTemplate),
      error => error.message === `平台 Profile ${field}；保留原配置，请先修复。`)
  }
})
