import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { discoverHost, purgeHost, restoreHost, startHost, stopHost } from '../installation-host.mts'
import { installedLocation } from '../installation-files.mts'
import { systemdUserEnvironment } from '../platform-lifecycle.mts'
import { workspaceLocator } from '../../../host/hep-context/contracts/paths.ts'

test('真实 systemd 归属配合 XDG 定位和 CLI 链接可精确清除并恢复', { skip: process.env.HEP_TEST_INSTALL_SYSTEMD !== '1' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-installation-host-'))
  const prefix = join(root, 'program'), dataRoot = join(root, 'data'), bin = join(root, 'bin')
  const workspaceId = `workspace-install-host-${randomUUID()}`
  const service = `hep-platform-${workspaceId}.service`, unit = join(homedir(), '.config/systemd/user', service)
  const previous = { PATH: process.env.PATH, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
  function manager(...args) { return spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', env: systemdUserEnvironment(), timeout: 15_000 }) }
  function systemd(...args) {
    const result = manager(...args)
    assert.equal(result.status, 0, result.error?.message || result.stderr)
    return result.stdout.trim()
  }
  assert.equal(existsSync(unit), false)
  t.after(() => {
    manager('stop', service)
    manager('disable', service)
    manager('reset-failed', service)
    rmSync(unit, { force: true })
    manager('daemon-reload')
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  for (const path of [join(prefix, '.hep/state'), join(prefix, 'platform'), join(prefix, 'packages/tooling/hep-deploy/platform-support'),
    dataRoot, bin, dirname(unit)]) mkdirSync(path, { recursive: true })
  writeFileSync(join(prefix, '.hep/state/installation.json'), JSON.stringify({ schemaVersion: 1, package: { arch: process.arch === 'arm64' ? 'arm64' : 'amd64' }, files: [] }))
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  process.env.PATH = bin + ':' + previous.PATH
  process.env.XDG_CONFIG_HOME = join(root, 'config')
  const locator = workspaceLocator(), locatorContent = JSON.stringify({ assetRoot: dataRoot, managerDshHome: join(dataRoot, '.hep/state/platform-home') })
  mkdirSync(dirname(locator), { recursive: true })
  mkdirSync(join(dataRoot, '.hep/state/platform-home'), { recursive: true, mode: 0o700 })
  writeFileSync(locator, locatorContent, { mode: 0o600 })
  writeFileSync(join(prefix, 'platform/dsh'), 'fixture dsh')
  symlinkSync(join(prefix, 'platform/dsh'), join(bin, 'dsh'))
  const unitContent = `[Service]\nEnvironment=HARNESS_PROGRAM_ROOT=${prefix}\nEnvironment=HARNESS_ASSET_ROOT=${dataRoot}\nExecStart=/bin/sleep infinity\n[Install]\nWantedBy=default.target\n`
  writeFileSync(unit, unitContent, { mode: 0o600, flag: 'wx' })
  writeFileSync(join(prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), `#!${process.execPath}
const {spawnSync}=require('node:child_process');
const [command,action]=process.argv.slice(2),service=${JSON.stringify(service)};
const ctl=(...args)=>spawnSync('systemctl',['--user',...args,service],{encoding:'utf8',env:${JSON.stringify(Object.fromEntries(Object.entries(systemdUserEnvironment()).filter(([key]) => ['PATH', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].includes(key))))}});
if(command==='autostart'&&action==='status'){
  console.log(JSON.stringify({unitOwned:true,service,unitPath:${JSON.stringify(unit)},active:ctl('is-active').stdout.trim(),enabled:ctl('is-enabled').stdout.trim()}));
}else{ const r=ctl(command==='autostart'?action:command); if(r.status!==0)process.stderr.write(r.stderr); process.exit(r.status??1); }
`, { mode: 0o755 })
  systemd('daemon-reload')
  systemd('enable', '--now', service)
  const location = installedLocation(prefix, dataRoot)
  const host = discoverHost(location)
  assert.equal(host.unit.active, true)
  assert.equal(host.unit.enabled, true)
  assert.deepEqual(host.links.map(link => link.path), [join(bin, 'dsh')])
  stopHost(location, host)
  purgeHost(location, host)
  for (const path of [unit, locator, join(bin, 'dsh')]) assert.equal(existsSync(path), false)
  restoreHost(location, host)
  startHost(location, host)
  assert.equal(systemd('is-active', service), 'active')
  assert.equal(readFileSync(unit, 'utf8'), unitContent)
  assert.equal(readFileSync(locator, 'utf8'), locatorContent)
  assert.equal(readFileSync(join(bin, 'dsh'), 'utf8'), 'fixture dsh')
})
