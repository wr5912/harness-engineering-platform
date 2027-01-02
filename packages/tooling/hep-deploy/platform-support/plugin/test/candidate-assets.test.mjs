import assert from 'node:assert/strict'
import test from 'node:test'
import { assertAssetPath } from '../../../../../host/hep-assets/contracts/candidate-files.ts'

test('业务资产拒绝旧 DSH 目录及运行环境文件，保留原生公开配置', () => {
  assert.doesNotThrow(() => assertAssetPath('deployment.env.example'))
  assert.doesNotThrow(() => assertAssetPath('dsh-home/profiles/web/cordis.patch.yml'))
  for (const path of ['dsh/workspace/.env', 'dsh/managed/plugin.mjs']) assert.throws(() => assertAssetPath(path), /当前 dsh-home 布局/)
  for (const path of ['.env', 'dsh-home/.env.local', 'project/key.llm-api-key']) assert.throws(() => assertAssetPath(path), /环境凭据/)
})
