import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('标准镜像携带中文字体，Chromium 仅在 standalone 构建阶段安装', () => {
  const dockerfile = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8')
  const [common, targets] = dockerfile.split('FROM runtime-common AS managed')
  const runtime = common.split('FROM ${DSH_NODE_BASE} AS runtime-common')[1]
  const [managed, standalone] = targets.split('FROM runtime-common AS standalone')
  assert.match(runtime, /install -y --no-install-recommends fontconfig fonts-noto-cjk/)
  assert.doesNotMatch(runtime + managed, /chromium/)
  assert.match(standalone, /install -y --no-install-recommends chromium/)
  assert.match(standalone, /chromium --version/)
  assert.match(standalone, /USER node/)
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
