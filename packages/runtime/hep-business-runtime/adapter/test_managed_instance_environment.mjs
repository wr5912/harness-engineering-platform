import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fallbackOriginField } from './instance-compose.mts'

const program = resolve(import.meta.dirname, '../../../..')
const entry = fileURLToPath(new URL('./managed-instance-environment.mts', import.meta.url))
const publishedProfile = new URL('./managed-published-profile.mts', import.meta.url).href
const image = 'sha256:' + 'b'.repeat(64)
const name = 'zz-test-compose-environment', project = 'dsh-dev-' + name

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-launch-compose-environment-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, 'instances', name), repository = join(root, 'data')
  const file = join(directory, 'compose.yaml'), config = join(repository, 'config/deployment.yaml')
  const patchDirectory = join(root, 'preflight'), home = join(root, 'original-home')
  for (const path of [directory, dirname(config), patchDirectory, home]) mkdirSync(path, { recursive: true })
  const contract = { preset_id: 'fixture-preset', image: { local_image_tag: 'hep:movable', image_id: image },
    workspace: join(root, 'source'), managed: join(root, 'managed'), presets: join(root, 'presets'),
    evaluation_patch: '/opt/dsh-adapter/evaluation-registry.patch.yml', patch: '/opt/dsh-managed/default.patch.yml',
    required_env_names: ['HEP_TEST_LAUNCH_DECLARED'], optional_env_names: ['HEP_TEST_LAUNCH_OPTIONAL'],
    environment_defaults: { HEP_TEST_LAUNCH_OPTIONAL: 'default' } }
  writeFileSync(config, JSON.stringify({ runtimeEnvironment: { HEP_TEST_LAUNCH_DECLARED: 'fixture-value' } }))
  writeFileSync(file, '{}\n')
  const call = (override = {}, fields = {}) => {
    const result = spawnSync(process.execPath, [entry, 'launch'], { encoding: 'utf8', timeout: 10_000,
      input: JSON.stringify({ program, repository, directory, project, mode: 'verification', resolvedEnvironment: true,
        ...override, contract: { ...contract, ...fields } }),
      env: { HOME: root, PATH: process.env.PATH, DOCKER_HOST: 'unix://' + join(root, 'no-docker.sock'),
        HEP_TEST_UNDECLARED: 'fixture-ambient', HEP_INSTANCE_PREVIEW_KEY: 'fixture-preview-key' } })
    const value = result.status === 0 ? JSON.parse(result.stdout) : undefined
    return { ...result, value }
  }
  return { root, directory, repository, patchDirectory, home, file, call }
}

test('托管插件容器预检使用托管实例的运行用户和组', t => {
  const f = fixture(t)
  const bin = join(f.root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$HOME/docker-args"\n', { mode: 0o755 })
  const input = [program, f.file, f.directory, image, { source: f.directory, target: '/var/lib/dsh/bundle' },
    { generation: 'fixture', profile: 'web', bundles: [], roots: [] }, { uid: 1517, gid: 1654 }]
  const script = [
    'import { readFileSync } from "node:fs"',
    'const { preflightManagedPublishedProfile } = await import(process.argv[1])',
    'preflightManagedPublishedProfile(...JSON.parse(readFileSync(0, "utf8")))',
  ].join('\n')
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script, publishedProfile], {
    encoding: 'utf8', input: JSON.stringify(input), timeout: 10_000,
    env: { HOME: f.root, PATH: bin + ':' + process.env.PATH },
  })
  assert.equal(result.status, 0, result.stderr)
  const args = readFileSync(join(f.root, 'docker-args'), 'utf8').trim().split('\n')
  assert.equal(args[args.indexOf('--user') + 1], '1517:1654')
})

test('启动与停前预检共享不可变镜像、凭据隔离和已登记派生卷', t => {
  const f = fixture(t)
  const origin = project + '-fallback-' + 'a'.repeat(12)
  writeFileSync(f.file, JSON.stringify({ name: project, [fallbackOriginField]: { image_id: image, volume: origin } }))
  const start = f.call({ imageId: image }, { image: { local_image_tag: 'hep:another-tag' }, reload_manifest: { home_directory: f.home } })
  assert.equal(start.status, 0, start.stderr)
  assert.equal(start.value.DSH_IMAGE_TAG, image)
  assert.equal(start.value.DSH_HOME_HOST, f.home)
  assert.equal(start.value.DSH_FALLBACK_VOLUME, project + '_' + origin)
  assert.equal(start.value.HEP_TEST_UNDECLARED, undefined)
  assert.equal(start.value.HEP_TEST_LAUNCH_DECLARED, undefined)
  assert.equal(start.value.HEP_INSTANCE_PREVIEW_KEY, undefined)
  const historic = f.call({}, { image: { local_image_tag: 'hep:legacy' } })
  assert.equal(historic.status, 0, historic.stderr)
  assert.equal(historic.value.DSH_IMAGE_TAG, 'hep:legacy')
  assert.equal(historic.value.DSH_FALLBACK_VOLUME, undefined)
  const nextId = 'sha256:' + 'c'.repeat(64)
  const preflight = f.call({ imageId: nextId, patchDirectory: f.patchDirectory }, { business_control: true })
  assert.equal(preflight.status, 0, preflight.stderr)
  assert.equal(preflight.value.DSH_IMAGE_TAG, nextId)
  assert.equal(preflight.value.DSH_FALLBACK_VOLUME, project + '-fallback-' + 'c'.repeat(64))
  assert.equal(preflight.value.DSH_MODEL_PATCH_HOST, join(f.patchDirectory, 'model.patch.yml'))
  assert.equal(preflight.value.DSH_BUSINESS_PATCH_HOST, join(f.patchDirectory, 'business.patch.yml'))
  assert.equal(preflight.value.DSH_WORKSPACE_PATH, '/work/project')
  assert.equal(JSON.parse(readFileSync(f.file))[fallbackOriginField].volume, origin)
})

test('原生参数装配保留普通、分析和历史直接启动的环境范围', t => {
  const f = fixture(t), profiles = join(f.directory, 'profiles'), analysis = join(f.directory, 'analysis')
  const normal = f.call({ mode: 'eval', resolvedEnvironment: false }, {
    profile_manifest: join(profiles, 'seed/package.json'), runtime_profile_manifest: join(profiles, 'runtime/package.json'),
    business_web_profile_manifest: join(profiles, 'business/package.json'),
    runtime_managed_patch: join(f.directory, 'managed.patch.yml') })
  assert.equal(normal.status, 0, normal.stderr)
  assert.equal(normal.value.HEP_TEST_LAUNCH_DECLARED, 'fixture-value')
  assert.equal(normal.value.HEP_TEST_LAUNCH_OPTIONAL, 'default')
  assert.equal(normal.value.DSH_WEB_PROFILE_MANIFEST_HOST, join(profiles, 'runtime/package.json'))
  assert.equal(normal.value.DSH_WEB_PROFILE_RUNTIME_MANIFEST_HOST, join(profiles, 'business/package.json'))
  assert.equal(normal.value.DSH_WEB_PROFILE_SEED_DIR_HOST, join(profiles, 'seed'))
  assert.equal(normal.value.DSH_MANAGED_PATCH, '/opt/dsh-profile-compat/managed.patch.yml')
  const grading = f.call({ analysis }, { project_workspace_host: '/not-mounted' })
  assert.equal(grading.status, 0, grading.stderr)
  assert.equal(grading.value.DSH_ANALYSIS_WORKSPACE_HOST, analysis)
  assert.equal(grading.value.DSH_WORKSPACE_PATH, '/work/evaluation-run')
  assert.equal(grading.value.DSH_EVAL_TARGET_PRESET, 'scenario-analysis')
  for (const key of ['DSH_MANAGED_HOST', 'DSH_PRESETS_HOST', 'DSH_PROJECT_WORKSPACE_HOST']) assert.equal(grading.value[key], undefined)
})
