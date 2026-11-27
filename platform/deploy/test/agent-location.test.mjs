import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { writeZipInstaller, zipCreate } from '../fsutil.mts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-standalone-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), bin = join(root, 'bin'), home = join(root, 'account home')
  const dockerConfig = join(root, 'docker-config'), apparentHome = join(root, 'environment home')
  const installed = join(home, 'standalone', 'zz-test-agent')
  for (const path of [join(source, 'config'), join(source, 'runtime'), bin, home, dockerConfig, apparentHome]) {
    mkdirSync(path, { recursive: true })
  }
  const launcher = join(source, 'standalone_agent_launcher')
  copyFileSync(fileURLToPath(new URL('../agent/runtime/standalone_agent_launcher', import.meta.url)), launcher)
  writeFileSync(join(source, 'manifest.json'), JSON.stringify({ schemaVersion: 2, kind: 'standalone-agent',
    source: { agentId: 'zz-test-agent', profile: 'web' } }, null, 2))
  writeFileSync(join(source, 'config/deployment.env'), 'AGENT_ID=zz-test-agent\nAGENT_PROFILE=web\nAGENT_PORT=18533\nAGENT_HOST=localhost\n')
  writeFileSync(join(source, 'config/compose.yaml'), '{}\n')
  writeFileSync(join(source, 'runtime/bootstrap-docker.sh'), '#!/bin/bash\nexit 0\n')
  writeFileSync(join(bin, 'getent'), '#!/bin/bash\nprintf "%s\\n" "$HEP_TEST_ACCOUNT"\n', { mode: 0o755 })
  const trace = join(dockerConfig, 'trace')
  writeFileSync(join(bin, 'docker'), '#!/bin/bash\nprintf \'%s\\n\' "$*" >> "$DOCKER_CONFIG/trace"\nif [ "${*: -2}" = \'config --images\' ]; then echo \'hep:fixture\'; fi\n', { mode: 0o755 })
  const environment = { ...process.env, PATH: bin + ':/usr/bin:/bin', HOME: apparentHome, DOCKER_CONFIG: dockerConfig,
    HEP_TEST_ACCOUNT: `fixture:x:${process.getuid()}:${process.getgid()}::${home}:/bin/bash` }
  const run = (args, executable = launcher) => spawnSync(executable, args, { encoding: 'utf8', cwd: root, env: environment })
  return { root, source, home, apparentHome, installed, launcher, trace, run }
}

for (const kind of ['解包内入口', 'ZIP 外层安装器']) test(kind + '固定安装目录，归档名和 HOME 环境不改变目标', t => {
  const f = fixture(t)
  let result
  if (kind === 'ZIP 外层安装器') {
    const archive = join(f.root, 'other-filename.zip')
    zipCreate(f.source, archive)
    writeZipInstaller(f.root, 'agent')
    result = f.run(['--archive', archive], join(f.root, 'install.sh'))
  } else result = f.run(['install'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(existsSync(join(f.installed, 'state/deployment.env')))
  assert.equal(existsSync(join(f.source, 'state/deployment.env')), false)
  assert.equal(existsSync(join(f.apparentHome, 'standalone')), false)
  assert.equal(existsSync(join(f.root, 'other-filename')), false)
  assert.ok(readFileSync(f.trace, 'utf8').includes('--project-directory ' + f.installed))
})

test('首次安装拒绝非规范前缀、身份不符、已有目标和链接，普通维护保持旧登记', t => {
  const f = fixture(t)
  const reject = (args, message) => {
    const result = f.run(args)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, message)
  }
  reject(['install', '--prefix', join(f.root, 'other')], /本包固定安装/)
  assert.equal(f.run(['status']).status, 0)
  assert.equal(existsSync(join(f.source, 'state/deployment.env')), false)
  reject(['start'], /尚未安装/)
  const config = join(f.source, 'config/deployment.env'), original = readFileSync(config, 'utf8')
  for (const row of ['AGENT_ID=zz-test-other', 'AGENT_PROFILE=sdk']) {
    writeFileSync(config, original.replace(new RegExp('^' + row.split('=')[0] + '=.*$', 'm'), row))
    reject(['install'], /部署身份与 manifest.json 不一致/)
  }
  writeFileSync(config, original)
  const parent = join(f.home, 'standalone')
  symlinkSync(f.root, parent)
  reject(['install'], /安装父目录必须为实体目录/)
  rmSync(parent)
  mkdirSync(parent)
  symlinkSync('missing-target', f.installed)
  reject(['install'], /独立安装目标已存在/)
  rmSync(f.installed)
  mkdirSync(f.installed)
  writeFileSync(join(f.installed, 'other.txt'), '保留')
  reject(['install'], /独立安装目标已存在/)
  assert.equal(readFileSync(join(f.installed, 'other.txt'), 'utf8'), '保留')
  const old = join(f.root, 'old installed')
  cpSync(f.source, old, { recursive: true })
  mkdirSync(join(old, 'state'))
  writeFileSync(join(old, 'state/deployment.env'), 'AGENT_PORT=18533\n')
  rmSync(join(old, 'manifest.json'))
  const legacy = join(old, 'standalone_agent_launcher')
  assert.equal(f.run(['start'], legacy).status, 0)
  assert.equal(f.run(['stop'], legacy).status, 0)
  assert.ok(readFileSync(f.trace, 'utf8').includes('--project-directory ' + old))
})
