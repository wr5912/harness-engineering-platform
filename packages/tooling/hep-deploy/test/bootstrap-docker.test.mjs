import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import test from 'node:test'

const script = new URL('../bootstrap-docker.sh', import.meta.url).pathname
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-compose-bootstrap-')), bin = join(root, 'bin'), resources = join(root, 'resources')
  const log = join(root, 'commands'), config = join(root, 'docker'), target = join(config, 'cli-plugins/docker-compose')
  mkdirSync(bin); mkdirSync(resources)
  const tmp = join(root, '.tmp/work')
  mkdirSync(tmp, { recursive: true })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const shell = (path, value) => writeFileSync(path, '#!/bin/bash\n' + value, { mode: 0o755 })
  for (const name of ['mkdir', 'mktemp', 'realpath', 'install', 'cp', 'mv', 'rm', 'sha256sum', 'cat']) symlinkSync('/usr/bin/' + name, join(bin, name))
  shell(join(bin, 'id'), 'echo "${HEP_TEST_UID:-0}"\n')
  shell(join(bin, 'systemctl'), 'echo "systemctl $*" >> "$HEP_TEST_LOG"\nif [ "$1" = start ]; then : > "$HEP_TEST_STARTED"; fi\n')
  const compose = `echo "compose-resource $*" >> "$HEP_TEST_LOG"
if [ "$1" = up ]; then echo '  --wait Wait for services'; [ "\${HEP_TEST_BAD_RESOURCE:-}" != 1 ]; exit; fi
if [ "\${*: -3}" = 'config --format json' ]; then cat > "$HEP_TEST_INPUT"; echo '{}'; fi
`
  const docker = `echo "docker $*" >> "$HEP_TEST_LOG"
if [ "$1" = info ] && [ "\${HEP_TEST_UNHEALTHY:-}" = 1 ] && [ ! -f "$HEP_TEST_STARTED" ]; then exit 1; fi
if [ "$1" = compose ]; then
  shift
  if [ -x "$DOCKER_CONFIG/cli-plugins/docker-compose" ] && [ "\${HEP_TEST_IGNORE_PRIVATE:-}" != 1 ]; then exec "$DOCKER_CONFIG/cli-plugins/docker-compose" "$@"; fi
  if [ "$1" = up ]; then
    if [ "\${HEP_TEST_OLD:-}" = wait ]; then echo '  --wait-timeout Timeout only'; else echo '  --wait Wait for services'; fi
    exit 0
  fi
  if [ "\${*: -3}" = 'config --format json' ]; then cat > "$HEP_TEST_INPUT"; [ "\${HEP_TEST_OLD:-}" != config ]; exit; fi
fi
`
  shell(join(bin, 'docker'), docker)
  const env = { ...process.env, PATH: bin, HOME: root, TMPDIR: tmp, DOCKER_CONFIG: config, HEP_TEST_LOG: log,
    HEP_TEST_INPUT: join(root, 'probe.yaml'), HEP_TEST_STARTED: join(root, 'started') }
  const run = (extra = {}, args = [resources]) => spawnSync('/bin/bash', [script, ...args], { env: { ...env, ...extra }, encoding: 'utf8' })
  const provide = () => {
    shell(join(resources, 'docker-compose'), compose)
    const hash = createHash('sha256').update(readFileSync(join(resources, 'docker-compose'))).digest('hex')
    writeFileSync(join(resources, 'SHA256SUMS'), `${hash}  docker-compose\n`)
  }
  return { root, bin, resources, log, config, target, env, run, provide, shell }
}

test('健康 Engine 与真正支持当前配置的 Compose 直接复用，普通用户无需提权', t => {
  const f = fixture(t), result = f.run({ HEP_TEST_UID: '1000' })
  assert.equal(result.status, 0, result.stderr)
  const calls = readFileSync(f.log, 'utf8')
  assert.match(calls, /docker compose up --help/)
  assert.match(calls, /config --format json/)
  assert.doesNotMatch(calls, /systemctl|compose-resource|install/)
  assert.equal(existsSync(f.config), false)
  const input = readFileSync(f.env.HEP_TEST_INPUT, 'utf8')
  assert.match(input, /required: false/); assert.match(input, /create_host_path: false/)
})

test('只读能力探测不以 version 或 --wait-timeout 代替实际 --wait 和 JSON 配置能力', t => {
  const f = fixture(t)
  for (const mode of ['wait', 'config']) {
    const result = f.run({ HEP_TEST_OLD: mode }, ['--check-compose'])
    assert.equal(result.status, 1, result.stderr)
    assert.equal(existsSync(f.config), false)
  }
  assert.equal(f.run({}, ['--check-compose']).status, 0)
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /systemctl|compose-resource|version/)
})

for (const mode of ['wait', 'config']) test(`已有 Compose version 可用但缺少 ${mode} 能力时离线安装私有插件，保留旧插件和 Engine`, t => {
  const f = fixture(t)
  mkdirSync(join(f.config, 'cli-plugins'), { recursive: true })
  f.shell(f.target, `if [ "$1" = version ]; then echo old-compose; exit 0; fi\nexit 1\n`)
  const old = readFileSync(f.target)
  f.provide()
  const result = f.run({ HEP_TEST_OLD: mode, HEP_TEST_UID: '1000' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(readFileSync(f.target), readFileSync(join(f.resources, 'docker-compose')))
  const backups = readdirSync(join(f.config, 'hep-backups'))
  assert.equal(backups.length, 1)
  assert.deepEqual(readFileSync(join(f.config, 'hep-backups', backups[0], 'docker-compose')), old)
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /systemctl|dockerd|daemon-reload|prune|\bdown\b/)
  assert.equal(f.run({ HEP_TEST_OLD: mode }, ['--check-compose']).status, 0)
})

test('资源缺失报告实际文件错误；摘要和能力探测差异只提醒并继续安装', t => {
  const f = fixture(t)
  let result = f.run({ HEP_TEST_OLD: 'wait' })
  assert.equal(result.status, 2); assert.match(result.stderr, /Compose 缺失或不支持/)
  f.provide()
  writeFileSync(join(f.resources, 'docker-compose'), readFileSync(join(f.resources, 'docker-compose'), 'utf8') + '\n# user edited package\n')
  result = f.run({ HEP_TEST_OLD: 'wait' })
  assert.equal(result.status, 0); assert.match(result.stderr, /摘要与记录不同/)
  f.provide()
  result = f.run({ HEP_TEST_OLD: 'wait', HEP_TEST_BAD_RESOURCE: '1' })
  assert.equal(result.status, 0); assert.match(result.stderr, /能力探测未通过/)
  assert.equal(existsSync(f.target), true)
})

test('私有插件探测未通过时仅提醒，旧插件备份保留且不修改 Engine', t => {
  const f = fixture(t)
  mkdirSync(join(f.config, 'cli-plugins'), { recursive: true })
  f.shell(f.target, 'echo old-compose\nexit 1\n')
  const old = readFileSync(f.target)
  f.provide()
  const result = f.run({ HEP_TEST_OLD: 'wait', HEP_TEST_IGNORE_PRIVATE: '1' })
  assert.equal(result.status, 0); assert.match(result.stderr, /能力探测未通过/)
  assert.deepEqual(readFileSync(f.target), readFileSync(join(f.resources, 'docker-compose')))
  const saved = readdirSync(join(f.config, 'hep-backups'))[0]
  assert.deepEqual(readFileSync(join(f.config, 'hep-backups', saved, 'docker-compose')), old)
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /systemctl|daemon-reload|prune|\bdown\b/)
})

test('已有 Engine 不健康时只启动原服务，不覆盖安装或自动清理容器', t => {
  const f = fixture(t), result = f.run({ HEP_TEST_UNHEALTHY: '1' })
  assert.equal(result.status, 0, result.stderr)
  const calls = readFileSync(f.log, 'utf8')
  assert.match(calls, /systemctl start docker/)
  assert.doesNotMatch(calls, /\b(?:enable|restart|daemon-reload|install|prune|rm|down)\b/)
  rmSync(f.env.HEP_TEST_STARTED)
  f.shell(join(f.bin, 'systemctl'), 'exit 1\n')
  const unavailable = f.run({ HEP_TEST_UNHEALTHY: '1' })
  assert.equal(unavailable.status, 2)
  assert.match(unavailable.stderr, /已有 Docker 命令但 Engine 不健康/)
})

test('缺少 Engine 时非 root 清晰失败，root 缺少资源仍在写系统之前退出', t => {
  const f = fixture(t)
  rmSync(join(f.bin, 'docker'))
  const denied = f.run({ HEP_TEST_UID: '1000' })
  assert.equal(denied.status, 2); assert.match(denied.stderr, /Engine 离线引导需要 root/)
  const missing = f.run()
  assert.equal(missing.status, 2); assert.match(missing.stderr, /Docker 离线资源应包含/)
  assert.equal(existsSync(f.config), false)
})
