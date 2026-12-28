import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('同一标准 Runtime 为托管和独立安装提供中文字体和 Chromium', () => {
  const dockerfile = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8')
  const stages = dockerfile.match(/^FROM .+ AS [a-z-]+$/gm)
  assert.deepEqual(stages, ['FROM ${DSH_NODE_BASE} AS build', 'FROM ${DSH_NODE_BASE} AS runtime'])
  const runtime = dockerfile.split(stages![1])[1]
  assert.match(runtime.replaceAll('\\\n', ''), /install -y --no-install-recommends\s+ca-certificates chromium fontconfig fonts-noto-cjk/)
  assert.match(runtime, /chromium --version/)
  assert.match(runtime, /USER node/)
  assert.match(runtime, /fc-cache -f/)
  assert.ok(runtime.includes("fc-match -f '%{family}\\n' 'sans-serif:lang=zh-cn'"))
  assert.ok(runtime.includes("grep -Eq 'Noto.*CJK'"))
  assert.ok(!runtime.includes('/usr/share/fonts'))
})

test('Runtime 装载验证的 Compose 使用实际镜像 ID', () => {
  const shell = readFileSync(new URL('./verify-load.sh', import.meta.url), 'utf8')
  const reference = shell.slice(shell.indexOf('task_image_ref=')).split('\n', 2).join('\n')
  const imageId = 'sha256:' + '2'.repeat(64)
  const script = 'task_image_tag=fixture\ntask_image_id="$1"\n' + reference + '\nprintf "%s\\n" "$DSH_IMAGE_TAG"'
  const result = spawnSync('bash', ['-eu', '-c', script, 'test-runtime-fonts', imageId], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), imageId)
})
