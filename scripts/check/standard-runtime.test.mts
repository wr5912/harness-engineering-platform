import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { standardRuntimeCheck } from './standard-runtime.mts'
import type { Context } from './types.mts'

const root = resolve(import.meta.dirname, '../..')
const adapter = 'packages/runtime/hep-business-runtime/adapter/'

async function check(file = '', change = (s: string) => s) {
  const read = (path: string) => {
    const bytes = readFileSync(resolve(root, path))
    return path === adapter + file ? Buffer.from(change(bytes.toString())) : bytes
  }
  return await standardRuntimeCheck.run({ root, read } as Context)
}

test('共享镜像配方的阶段、安装命令和输入均已登记', async () => {
  assert.deepEqual(await check(), [])
})

for (const [name, file, change] of [
  ['追加 npm', 'Dockerfile', (s: string) => s + '\nRUN npm install example\n'],
  ['同行 pip', 'Dockerfile', (s: string) => s.replace('&& corepack enable', '&& corepack enable && pip install example')],
  ['缺少哈希', 'Dockerfile', (s: string) => s.replace('--require-hashes ', '')],
  ['新增阶段', 'Dockerfile', (s: string) => s + '\nFROM unapproved\n'],
  ['间接下载', 'omit-dsh-mcp-test-deps.mts', (s: string) => s + "\nawait fetch('https://example.invalid/unlocked')\n"],
  ['构建入口', 'build-image.sh', (s: string) => s + '\ncurl https://example.invalid/unlocked\n'],
  ['依赖脚本', 'standalone-deps/package.json', (s: string) => JSON.stringify({ ...JSON.parse(s), scripts: { install: 'npm install example' } })],
] as const) {
  test(`静态拒绝${name}，不运行配方`, async () => assert.ok((await check(file, change)).length))
}
