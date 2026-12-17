import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { bundlePaths } from '../bundle-layout.mts'
import { backupVolumes, discoverDocker, purgeDocker, restoreDocker, stopDocker } from '../installation-docker.mts'
import { installedLocation } from '../installation-files.mts'
import { run } from '../fsutil.mts'

const image = process.env.HARNESS_TEST_DSH_IMAGE
test('真实 Docker 命名卷备份恢复校验数据并保留其他工作区', { skip: !image, timeout: 180_000 }, async t => {
  const docker = (...args) => run('docker', args).trim()
  const imageId = docker('image', 'inspect', '--format', '{{.Id}}', image)
  const tag = randomUUID().slice(0, 8), own = `hep-t15-${tag}-own`, other = `hep-t15-${tag}-other`
  const workspace = `workspace-t15-${tag}`, previous = `workspace-t15-other-${tag}`
  const root = mkdtempSync(join(tmpdir(), 'hep-t15-docker-'))
  const prefix = join(root, 'program'), dataRoot = join(root, 'data'), backups = join(root, 'backup')
  const touched = new Map()
  t.after(() => {
    for (const [volume, owner] of touched) {
      if (!docker('volume', 'ls', '-q', '--filter', `label=io.hep.workspace=${owner}`).split('\n').includes(volume)) continue
      docker('volume', 'rm', volume)
    }
    rmSync(root, { recursive: true, force: true })
  })
  for (const directory of [join(prefix, '.hep/state'), join(root, bundlePaths.managerHome), dataRoot, backups]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(prefix, '.hep/state/installation.json'), JSON.stringify({ schemaVersion: 1, package: { arch: process.arch === 'arm64' ? 'arm64' : 'amd64' }, files: [], image: { id: imageId } }))
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  for (const [name, owner] of [[own, workspace], [other, previous]]) {
    docker('volume', 'create', '--label', `io.hep.workspace=${owner}`, name)
    touched.set(name, owner)
    docker('run', '--rm', '--network', 'none', '--pull', 'never', '--user', '0:0', '--mount', `type=volume,source=${name},target=/data`,
      '--entrypoint', '/bin/sh', imageId, '-c', 'printf "%s" "local fixture bytes" > /data/session.txt && chown 1000:1000 /data/session.txt && chmod 0600 /data/session.txt')
  }
  const location = installedLocation(prefix, dataRoot), state = await discoverDocker(location)
  assert.deepEqual(state.volumes.map(volume => volume.name), [own])
  const content = name => docker('run', '--rm', '--network', 'none', '--pull', 'never', '--mount', `type=volume,source=${name},target=/data,readonly`,
    '--entrypoint', 'cat', imageId, '/data/session.txt')
  backupVolumes(state, backups)
  purgeDocker(state)
  assert.deepEqual((await discoverDocker(location)).volumes, [])
  assert.equal(content(other), 'local fixture bytes')
  restoreDocker(location, state, backups)
  assert.equal(content(own), 'local fixture bytes')
  assert.equal(content(other), 'local fixture bytes')
})

test('同名旧 Compose 项目只清理挂载在本安装内的容器', { skip: !image, timeout: 90_000 }, async t => {
  const docker = (...args) => run('docker', args).trim()
  const tag = randomUUID().slice(0, 8), name = `retained-${tag}`, project = `dsh-dev-${name}`
  const root = mkdtempSync(join(tmpdir(), 'hep-t15-legacy-'))
  const prefix = join(root, 'program'), dataRoot = join(root, 'data'), other = join(root, 'other')
  const instance = join(dataRoot, '.hep/state/instances', name), workspace = `workspace-t15-${tag}`
  const touched = []
  t.after(() => {
    for (const id of touched) {
      if (docker('ps', '-aq', '--no-trunc', '--filter', `id=${id}`).includes(id)) docker('rm', '--force', id)
    }
    rmSync(root, { recursive: true, force: true })
  })
  for (const directory of [join(prefix, '.hep/state'), join(root, bundlePaths.managerHome), dataRoot, other, instance]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(prefix, '.hep/state/installation.json'), JSON.stringify({ schemaVersion: 1, package: { arch: process.arch === 'arm64' ? 'arm64' : 'amd64' }, files: [] }))
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  writeFileSync(join(instance, 'instance.json'), JSON.stringify({ name, project, asset_root: dataRoot }))
  const destinations = ['/third', '/owned', '/before']
  for (const source of [instance, other]) touched.push(docker('run', '--detach', '--network', 'none', '--pull', 'never',
    '--label', `com.docker.compose.project=${project}`,
    ...destinations.flatMap(target => ['--mount', `type=bind,source=${source},target=${target},readonly`]),
    '--entrypoint', '/bin/sh', image, '-c', 'exec sleep 120'))
  const location = installedLocation(prefix, dataRoot), resources = await discoverDocker(location)
  assert.deepEqual(resources.containers.map(container => container.id), [touched[0]])
  assert.deepEqual(resources.containers[0].binds.map(mount => mount.Destination), destinations.toSorted())
  assert.deepEqual(await discoverDocker(location), resources)
  stopDocker(resources)
  purgeDocker(resources)
  assert.equal(docker('ps', '-aq', '--filter', `id=${touched[0]}`), '')
  assert.equal(docker('inspect', '--format', '{{.State.Running}}', touched[1]), 'true')
})
