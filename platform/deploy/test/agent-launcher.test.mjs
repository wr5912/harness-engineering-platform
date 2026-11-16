import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const imageId = `sha256:${'a'.repeat(64)}`, fingerprint = `sha256:${'b'.repeat(64)}`, arch = process.arch === 'arm64' ? 'arm64' : 'amd64'

function fixture(t, profile = 'web') {
  const root = mkdtempSync(join(tmpdir(), 'agent-launcher-')), bin = join(root, 'bin'), log = join(root, 'docker.log'), input = join(root, 'mcp-input')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'runtime')); mkdirSync(join(root, 'state')); mkdirSync(bin)
  copyFileSync(new URL('../bootstrap-docker.sh', import.meta.url), join(root, 'runtime/bootstrap-docker.sh'))
  copyFileSync(new URL('../agent/runtime/standalone_agent_launcher', import.meta.url), join(root, 'standalone_agent_launcher'))
  writeFileSync(join(root, 'runtime/bundle.env'), `AGENT_ID=fixture\nAGENT_PROFILE=${profile}\nAGENT_ARCH=${arch}\nIMAGE_TAG=fixture/runtime\nIMAGE_ID=${imageId}\nIMAGE_FINGERPRINT=${fingerprint}\n`)
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({ kind: 'standalone-agent', image: { id: imageId, tag: 'fixture/runtime', fingerprint }, package: { arch } }))
  writeFileSync(join(root, 'runtime/compose.yaml'), JSON.stringify({ services: { init: { image: imageId }, dsh: { image: imageId } } }))
  writeFileSync(join(root, 'state/deployment.env'), 'AGENT_PORT=28027\nAGENT_HOST=127.0.0.1\nCOMPOSE_PROJECT_NAME=launcher-fixture\n')
  writeFileSync(join(bin, 'docker'), `#!/bin/bash
if [ "$1" = run ]; then printf 'run verify-runtime port=%s\n' "$AGENT_PORT" >> "$LAUNCHER_LOG"; else printf '%s port=%s\n' "$*" "$AGENT_PORT" >> "$LAUNCHER_LOG"; fi
if [ "$1 $2" = 'image inspect' ]; then
  if [ -n "$LAUNCHER_INSPECT_ERROR" ]; then printf '%s\n' "$LAUNCHER_INSPECT_ERROR" >&2; exit 1; fi
  printf '%s\n' "$LAUNCHER_IMAGE_META"; exit 0
fi
if [ "$1" = info ] && [ -n "$LAUNCHER_DOCKER_ERROR" ]; then printf '%s\n' "$LAUNCHER_DOCKER_ERROR" >&2; exit 1; fi
if [ "\${*: -3}" = 'config --format json' ]; then cat "$LAUNCHER_COMPOSE"; exit 0; fi
if [ "$1 $2 $3" = 'compose up --help' ]; then echo '  --wait Wait for services'; exit 0; fi
if [ "$1" = run ]; then
  while [ "$1" != -e ]; do shift; done
  shift; script=$1; shift
  node -e "\${script//\\/runtime-manifest.json/$LAUNCHER_MANIFEST}" "$@"
  exit $?
fi
if [ "\${*: -1}" = configure-mcp ]; then cat > "$LAUNCHER_INPUT"; exit "$LAUNCHER_CONFIGURE_EXIT"; fi
`, { mode: 0o755 })
  const run = (args, extra = {}) => spawnSync('bash', [join(root, 'standalone_agent_launcher'), ...args], { encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH, LAUNCHER_LOG: log, LAUNCHER_INPUT: input, LAUNCHER_CONFIGURE_EXIT: '0', LAUNCHER_MANIFEST: join(root, 'manifest.json'), LAUNCHER_COMPOSE: join(root, 'runtime/compose.yaml'), LAUNCHER_IMAGE_META: `${imageId}|linux|${arch}|${fingerprint}`, ...extra } })
  return { root, log, input, run }
}

function bootstrapFixture(t, profile, missing) {
  const f = fixture(t, profile), bin = join(f.root, 'bin'), template = join(f.root, 'docker-template')
  copyFileSync(join(bin, 'docker'), template)
  for (const name of ['awk', 'bash', 'cat', 'chmod', 'cksum', 'cp', 'dirname', 'flock', 'hostname', 'id', 'mkdir', 'mv', 'rm', 'uname']) {
    const executable = ['/usr/bin', '/bin'].map(directory => join(directory, name)).find(existsSync)
    assert.ok(executable, `测试所需系统命令不存在：${name}`)
    symlinkSync(executable, join(bin, name))
  }
  symlinkSync(process.execPath, join(bin, 'node'))
  if (missing === 'docker') rmSync(join(bin, 'docker'))
  else writeFileSync(join(bin, 'docker'), '#!/bin/bash\nif [ "$1 $2" = "compose version" ] && [ ! -f "$LAUNCHER_COMPOSE_READY" ]; then ' + (missing === 'compose' ? 'exit 1' : 'echo old-compose; exit 0') + '; fi\nexec "$LAUNCHER_DOCKER_TEMPLATE" "$@"\n', { mode: 0o755 })
  mkdirSync(join(f.root, 'host-resources'))
  writeFileSync(join(f.root, 'runtime/bootstrap-docker.sh'), `#!/bin/bash
set -euo pipefail
if [ "$1" = --check-compose ]; then [ -x "$LAUNCHER_FAKE_BIN/docker" ] && [ -f "$LAUNCHER_COMPOSE_READY" ]; exit; fi
printf '%s\\n' "$1" > "$LAUNCHER_BOOTSTRAP_TRACE"
if [ "\${LAUNCHER_BOOTSTRAP_EXIT:-0}" != 0 ]; then echo 'fixture-bootstrap-failed' >&2; exit "$LAUNCHER_BOOTSTRAP_EXIT"; fi
if [ ! -x "$LAUNCHER_FAKE_BIN/docker" ]; then cp "$LAUNCHER_DOCKER_TEMPLATE" "$LAUNCHER_FAKE_BIN/docker"; fi
: > "$LAUNCHER_COMPOSE_READY"
`, { mode: 0o755 })
  const environment = { PATH: bin, LAUNCHER_FAKE_BIN: bin, LAUNCHER_DOCKER_TEMPLATE: template,
    LAUNCHER_BOOTSTRAP_TRACE: join(f.root, 'bootstrap.log'), LAUNCHER_COMPOSE_READY: join(f.root, 'compose-ready') }
  return { ...f, environment }
}

for (const profile of ['web', 'sdk']) for (const missing of ['docker', 'compose', 'old-compose']) {
  test(`${profile} 首次安装缺少 ${missing} 时从随包资源自动准备，再核对镜像并启动`, t => {
    const f = bootstrapFixture(t, profile, missing), result = f.run(['install'], f.environment)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(f.root, 'bootstrap.log'), 'utf8').trim(), join(f.root, 'host-resources'))
    assert.match(readFileSync(f.log, 'utf8'), /image inspect/)
    assert.match(result.stdout, profile === 'sdk' ? /SDK 环境已准备/ : /智能体已启动/)
  })
}

test('宿主依赖准备失败保留原始错误和退出码，不继续创建业务容器', t => {
  const f = bootstrapFixture(t, 'web', 'docker'), result = f.run(['install'], { ...f.environment, LAUNCHER_BOOTSTRAP_EXIT: '17' })
  assert.equal(result.status, 17)
  assert.match(result.stderr, /fixture-bootstrap-failed/)
  assert.equal(existsSync(f.log), false)
  assert.doesNotMatch(result.stdout, /智能体已启动/)
})

test('安装介质缺少引导程序时指出实际路径，状态查询不自动安装宿主依赖', t => {
  const f = bootstrapFixture(t, 'web', 'docker')
  const status = f.run(['status'], f.environment)
  assert.equal(status.status, 2)
  assert.equal(existsSync(join(f.root, 'bootstrap.log')), false)
  rmSync(join(f.root, 'runtime/bootstrap-docker.sh'))
  const install = f.run(['install'], f.environment)
  assert.equal(install.status, 2)
  assert.ok(install.stderr.includes(join(f.root, 'runtime/bootstrap-docker.sh')))
  assert.match(install.stderr, /host-resources/)
  assert.equal(existsSync(f.log), false)
})

test('帮助和错误参数直接显示完整用法，不调用 Docker、不输出 Token', t => {
  const f = fixture(t)
  for (const args of [['-h'], ['--help'], ['start', '-h']]) {
    const r = f.run(args); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /--mcp-server/); assert.match(r.stdout, /用法：\.\/standalone_agent_launcher /); assert.doesNotMatch(r.stdout, /\.\/agent(?: |$)/)
  }
  for (const args of [['unknown'], ['stop', 'extra'], ['start', '--mcp-url'], ['start', '--mcp-url', 'http://test/mcp'], ['restart', '--mcp-server', 'soc'], ['start', '--mcp-server', 'soc', '--mcp-url', 'bad'], ['configure', '--config-file', '/missing'], ['run', '--input-file'], ['configure', '--mcp-token', 'must-not-echo']]) {
    const r = f.run(args); assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /用法：/); assert.doesNotMatch(r.stdout + r.stderr, /must-not-echo/)
  }
  assert.equal(existsSync(f.log), false)
})

test('启动、安装和 SDK 强制核验清单、镜像及 Compose，缺失身份不能绕过', t => {
  for (const profile of ['web', 'sdk']) {
    for (const action of profile === 'web' ? ['install', 'start', 'restart', 'configure'] : ['install', 'prepare-sdk', 'example']) {
      const f = fixture(t, profile)
      for (const meta of [`${imageId}|linux|${arch}|wrong`, `${imageId}|windows|${arch}|${fingerprint}`, `${imageId}|linux|other|${fingerprint}`]) {
        const result = f.run([action], { LAUNCHER_IMAGE_META: meta })
        assert.equal(result.status, 2, result.stderr); assert.match(result.stderr, /标准 Runtime 镜像/)
      }
      for (const services of [{ init: { image: imageId }, dsh: { image: 'node:24' } }, { init: { image: imageId }, dsh: { image: imageId, build: '.' } }, { init: { image: imageId }, dsh: { image: imageId }, extra: { image: 'custom/runtime' } }]) {
        writeFileSync(join(f.root, 'runtime/compose.yaml'), JSON.stringify({ services }))
        const result = f.run([action]); assert.equal(result.status, 2, result.stderr); assert.match(result.stderr, /Compose 必须只使用/)
      }
      writeFileSync(join(f.root, 'manifest.json'), JSON.stringify({ kind: 'standalone-agent', image: { id: imageId, tag: 'fixture/runtime', fingerprint: 'changed' }, package: { arch } }))
      const changed = f.run([action]); assert.equal(changed.status, 2, changed.stderr); assert.match(changed.stderr, /包清单/)
      writeFileSync(join(f.root, 'runtime/bundle.env'), `AGENT_ID=fixture\nAGENT_PROFILE=${profile}\nIMAGE_TAG=fixture/runtime\n`)
      const missing = f.run([action]); assert.equal(missing.status, 2, missing.stderr); assert.match(missing.stderr, /缺少完整/)
      assert.doesNotMatch(readFileSync(f.log, 'utf8'), /(?: up -d | run --rm -T init| load )/)
    }
  }
})

test('打开入口使用当前配置的直接地址，无需认证文件或访问 Token', t => {
  const f = fixture(t)
  const result = f.run(['open'], { DISPLAY: '', WAYLAND_DISPLAY: '' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'http://127.0.0.1:28027/assistant/')
  assert.equal(existsSync(f.log), false)
})

test('校验失败指明具体字段、服务、期望值与实际值', t => {
  const f = fixture(t)
  const fingerprintFailure = f.run(['start'], { LAUNCHER_IMAGE_META: `${imageId}|linux|${arch}|changed` })
  assert.equal(fingerprintFailure.status, 2)
  assert.match(fingerprintFailure.stderr, /fingerprint 不符/)
  assert.ok(fingerprintFailure.stderr.includes(`期望 ${fingerprint}，实际 changed`))
  writeFileSync(join(f.root, 'runtime/compose.yaml'), JSON.stringify({ services: { init: { image: imageId }, dsh: { image: 'alpine:latest' } } }))
  const imageFailure = f.run(['start'])
  assert.equal(imageFailure.status, 2)
  assert.ok(imageFailure.stderr.includes(`services.dsh.image 期望 ${imageId}，实际 alpine:latest`))
  writeFileSync(join(f.root, 'runtime/compose.yaml'), JSON.stringify({ services: { init: { image: imageId }, dsh: { image: imageId, build: '.' } } }))
  assert.match(f.run(['start']).stderr, /services\.dsh\.build 禁止设置/)
  writeFileSync(join(f.root, 'runtime/compose.yaml'), JSON.stringify({ services: { init: { image: imageId }, dsh: { image: imageId } } }))
  writeFileSync(join(f.root, 'manifest.json'), JSON.stringify({ kind: 'standalone-agent', image: { id: 'wrong', tag: 'fixture/runtime', fingerprint }, package: { arch } }))
  assert.ok(f.run(['start']).stderr.includes(`manifest.json 的 image.id 不符：期望 ${imageId}，实际 wrong`))
  writeFileSync(join(f.root, 'runtime/bundle.env'), 'IMAGE_ID=bad\n')
  assert.match(f.run(['start']).stderr, /IMAGE_ID 期望 sha256:.*实际 bad/)
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /(?: up -d | run --rm -T init| load )/)
})

test('Docker 服务故障与镜像缺失分别保留原始原因，不启动或载入镜像', t => {
  const f = fixture(t)
  const daemon = f.run(['start'], { LAUNCHER_INSPECT_ERROR: 'permission denied while trying to connect to /var/run/docker.sock', LAUNCHER_DOCKER_ERROR: 'Docker daemon is not running' })
  assert.equal(daemon.status, 2)
  assert.match(daemon.stderr, /无法查询标准 Runtime 镜像 fixture\/runtime/)
  assert.match(daemon.stderr, /permission denied.*docker\.sock/)
  assert.match(daemon.stderr, /Docker 服务检查失败：Docker daemon is not running/)
  assert.doesNotMatch(daemon.stderr, /请恢复安装介质/)
  const missing = f.run(['start'], { LAUNCHER_INSPECT_ERROR: 'Error: No such image: fixture/runtime' })
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /查询原因：Error: No such image: fixture\/runtime/)
  assert.match(missing.stderr, /images\/dsh-runtime\.tar 不存在/)
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /(?: up -d | run --rm -T init| load )/)
})

test('启动、重启和配置的 MCP 参数通过 stdin 进入当前配置，Docker 参数不携带凭据', t => {
  const f = fixture(t)
  for (const action of ['start', 'restart', 'configure']) {
    const r = f.run([action, '--mcp-server', 'soc', '--mcp-url', 'http://new.test/openapi.json', '--mcp-token', 'test-secret-"-\\-$'])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readFileSync(f.input, 'utf8'), 'soc\0http://new.test/openapi.json\0test-secret-"-\\-$\0')
    assert.doesNotMatch(readFileSync(f.log, 'utf8') + r.stdout + r.stderr, /test-secret/)
    if (action !== 'configure') assert.match(readFileSync(f.log, 'utf8').split('\n').findLast(line => line.includes(' up ')), /up -d --force-recreate --wait dsh/)
  }
  assert.match(readFileSync(f.log, 'utf8'), /up -d --force-recreate --wait dsh/)
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /(?:^| )build(?: |$)/m)
  assert.equal(f.run(['configure', '--mcp-server', 'soc', '--mcp-token', '']).status, 0)
  assert.equal(readFileSync(f.input, 'utf8'), 'soc\0\0\0')
  assert.equal(f.run(['configure', '--mcp-server', 'soc', '--mcp-url', 'http://new.test/mcp']).status, 0)
  assert.equal(readFileSync(f.input, 'utf8'), 'soc\0http://new.test/mcp\0')
  const failure = f.run(['restart', '--mcp-server', 'soc', '--mcp-token', 'test-secret'], { LAUNCHER_CONFIGURE_EXIT: '1' })
  assert.equal(failure.status, 2); assert.match(failure.stderr, /用法：/)
})

test('重启重新读取配置文件端口并重新建立映射，SDK 不重放任务', t => {
  const f = fixture(t)
  assert.equal(f.run(['start']).status, 0)
  assert.equal(f.run(['restart']).status, 0)
  writeFileSync(join(f.root, 'state/deployment.env'), 'AGENT_PORT=28028\nAGENT_HOST=127.0.0.1\n')
  assert.equal(f.run(['restart']).status, 0)
  const log = readFileSync(f.log, 'utf8')
  assert.match(log, /up -d --wait dsh port=28027/)
  assert.match(log, /up -d --force-recreate --wait dsh port=28027/)
  assert.match(log, /up -d --force-recreate --wait dsh port=28028/)
  writeFileSync(join(f.root, 'state/deployment.env'), 'AGENT_PORT=65536\n')
  const invalid = f.run(['start']); assert.equal(invalid.status, 2); assert.match(invalid.stderr, /用法：/)
  const sdk = fixture(t, 'sdk'), result = sdk.run(['restart'])
  assert.equal(result.status, 2); assert.match(result.stderr, /不会自动重放/); assert.equal(existsSync(sdk.log), false)
})

test('清理只移除本实例容器和安装介质，保留 Harness、HOME 和配置', t => {
  const f = fixture(t)
  for (const file of ['images/dsh-runtime.tar', 'offline/docker/archive', 'host-resources/docker.tgz', 'assets/workspace/AGENTS.md', 'state/home/session']) {
    mkdirSync(join(f.root, file, '..'), { recursive: true }); writeFileSync(join(f.root, file), 'retained-or-media')
  }
  const result = f.run(['cleanup'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(readFileSync(f.log, 'utf8'), /down --remove-orphans/)
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /--rmi|--volumes|\bprune\b/)
  for (const file of ['assets/workspace/AGENTS.md', 'state/home/session', 'state/deployment.env']) assert.ok(existsSync(join(f.root, file)))
  assert.equal(existsSync(join(f.root, 'images')), false)
  assert.equal(existsSync(join(f.root, 'offline')), false)
  assert.equal(existsSync(join(f.root, 'host-resources')), false)
})
