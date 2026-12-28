import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createWorkspaceOperation } from '../../../host/hep-context/contracts/paths.ts'
import { buildxResource } from '../build-host.mts'
import { baseArchiveFixture } from './base-image-fixture.mjs'

const repository = fileURLToPath(new URL('../../../..', import.meta.url))
const arch = process.arch === 'arm64' ? 'amd64' : 'arm64'
function fixture(t) {
  const root = createWorkspaceOperation(repository, 'docker-resources')
  const program = join(root, 'program'), forbidden = join(root, 'forbidden')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const file of ['packages/tooling/hep-deploy/cli.mts', 'packages/tooling/hep-deploy/cli-usage.mts', 'packages/tooling/hep-deploy/bundle-layout.mts',
    'packages/tooling/hep-deploy/build/build-env.mts', 'packages/tooling/hep-deploy/build/build-npm.mts', 'packages/tooling/hep-deploy/build/pnpm-lock.mts',
    'packages/tooling/hep-deploy/docker-resources.mts', 'packages/tooling/hep-deploy/build-host.mts',
    'packages/tooling/hep-deploy/manifest.mts', 'packages/tooling/hep-deploy/download.mts', 'packages/tooling/hep-deploy/agent/process.mts', 'packages/host/hep-context/contracts/redaction.ts',
    'packages/tooling/hep-deploy/base-image-resources.mts', 'packages/tooling/hep-deploy/image.mts', 'packages/tooling/hep-deploy/image-archive.mts', 'packages/tooling/hep-deploy/fsutil.mts',
    'packages/host/hep-context/contracts/file-entries.ts', 'packages/host/hep-context/contracts/sha256-file.ts',
    'packages/host/hep-context/contracts/paths.ts', 'packages/host/hep-context/contracts/environment-schema.ts', 'packages/host/hep-context/contracts/source-lock.ts',
    'packages/host/hep-context/contracts/program-io.ts', 'packages/host/hep-context/contracts/strict-json.ts',
    'packages/runtime/hep-business-runtime/adapter/runtime-role.mts']) {
    mkdirSync(dirname(join(program, file)), { recursive: true })
    copyFileSync(join(repository, file), join(program, file))
  }
  const bin = join(root, 'bin'); mkdirSync(bin)
  for (const name of ['pnpm', 'npm', 'docker']) writeFileSync(join(bin, name), `#!/bin/sh\ntouch '${forbidden}'\nexit 99\n`, { mode: 0o755 })
  const invoke = args => spawnSync(process.execPath, [join(program, 'packages/tooling/hep-deploy/cli.mts'), ...args], {
    encoding: 'utf8', timeout: 20_000, env: { ...process.env, PATH: bin + ':' + process.env.PATH },
  })
  return { root, program, forbidden, invoke }
}
function binary() {
  const bytes = Buffer.alloc(120)
  bytes.writeUInt32BE(0x7f454c46); bytes[4] = 2; bytes[5] = 1
  bytes.writeUInt16LE(arch === 'amd64' ? 62 : 183, 18)
  bytes.writeBigUInt64LE(64n, 32); bytes.writeUInt16LE(56, 54); bytes.writeUInt16LE(1, 56); bytes.writeUInt32LE(1, 64)
  return bytes
}

test('正式 CLI 在无插件依赖/源码锁的环境跨架构准备并复用已校验离线资源，不构建镜像', t => {
  const f = fixture(t), source = join(f.root, 'source'), unpacked = join(f.root, 'unpacked'), out = join(f.root, 'output')
  mkdirSync(source); mkdirSync(join(unpacked, 'docker'), { recursive: true })
  for (const name of ['containerd', 'containerd-shim-runc-v2', 'ctr', 'docker', 'dockerd', 'docker-init', 'docker-proxy', 'runc']) writeFileSync(join(unpacked, 'docker', name), binary(), { mode: 0o755 })
  writeFileSync(join(source, 'docker-compose'), binary(), { mode: 0o755 })
  execFileSync('tar', ['-czf', join(source, 'docker-29.1.5.tgz'), '-C', unpacked, 'docker'])
  const prepared = f.invoke(['docker-resources-prepare', '--arch', arch, '--out', out, '--source-directory', source, '--offline'])
  assert.equal(prepared.status, 0, prepared.stderr)
  const manifest = JSON.parse(prepared.stdout)
  assert.equal(manifest.arch, arch)
  assert.equal(manifest.sources.docker.kind, 'provided-directory')
  assert.deepEqual(readdirSync(out).sort(), ['SHA256SUMS', 'docker-29.1.5.tgz', 'docker-compose', 'manifest.json'].sort())
  rmSync(source, { recursive: true })
  const cached = f.invoke(['docker-resources-prepare', '--arch', arch, '--out', out, '--offline'])
  assert.equal(cached.status, 0, cached.stderr)
  assert.deepEqual(JSON.parse(cached.stdout), manifest)
  // 独立子进程使用测试发行摘要替代外部 Buildx 发行，不在测试中联网获取第三方二进制。
  const buildxPayload = Buffer.from('本轮固定架构的 Buildx 发行夹具'), buildxSha = createHash('sha256').update(buildxPayload).digest('hex')
  const builder = join(f.program, 'packages/tooling/hep-deploy/build-host.mts')
  writeFileSync(builder, readFileSync(builder, 'utf8').replace(buildxResource.sha256[arch], buildxSha))
  const builderSource = join(f.root, 'builder-source'), builderOutput = join(f.root, 'builder-cache')
  mkdirSync(builderSource); writeFileSync(join(builderSource, 'docker-buildx'), buildxPayload)
  const withBuildx = f.invoke(['docker-resources-prepare', '--arch', arch, '--out', out, '--buildx-out', builderOutput,
    '--buildx-source-directory', builderSource, '--offline'])
  assert.equal(withBuildx.status, 0, withBuildx.stderr)
  assert.equal(JSON.parse(withBuildx.stdout).buildx.sha256, buildxSha)
  assert.deepEqual(readFileSync(join(builderOutput, 'docker-buildx')), buildxPayload)
  rmSync(builderSource, { recursive: true })
  const reusedBuildx = f.invoke(['docker-resources-prepare', '--arch', arch, '--out', out, '--buildx-out', builderOutput, '--offline'])
  assert.equal(reusedBuildx.status, 0, reusedBuildx.stderr)
  assert.deepEqual(JSON.parse(reusedBuildx.stdout), JSON.parse(withBuildx.stdout))
  const baseSource = baseArchiveFixture(join(f.root, 'base-source')), baseOutput = join(f.root, 'base-cache')
  mkdirSync(join(f.program, 'packages/runtime/hep-business-runtime/adapter'), { recursive: true })
  writeFileSync(join(f.program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), JSON.stringify({ node_base: baseSource.reference }))
  const withBase = f.invoke(['docker-resources-prepare', '--arch', arch, '--out', out, '--base-image-out', baseOutput,
    '--base-image-source-directory', dirname(baseSource.archive), '--offline'])
  assert.equal(withBase.status, 0, withBase.stderr)
  assert.equal(JSON.parse(withBase.stdout).baseImage.id, baseSource.digest)
  assert.equal(JSON.parse(withBase.stdout).baseImage.arch, arch)
  rmSync(dirname(baseSource.archive), { recursive: true })
  const reusedBase = f.invoke(['docker-resources-prepare', '--arch', arch, '--out', out, '--base-image-out', baseOutput, '--offline'])
  assert.equal(reusedBase.status, 0, reusedBase.stderr)
  assert.deepEqual(JSON.parse(reusedBase.stdout), JSON.parse(withBase.stdout))
  assert.equal(existsSync(f.forbidden), false)
  assert.equal(existsSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/lib')), false)
})

test('帮助、参数和离线缺失资源均在实际前置条件处反馈，不准备构建依赖', t => {
  const f = fixture(t), out = join(f.root, 'output')
  const help = f.invoke(['docker-resources-prepare', '--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /docker-resources-prepare --arch amd64\|arm64/)
  for (const args of [[], ['--arch', 'riscv64', '--out', out], ['--arch', arch], ['--arch', arch, '--out', out, '--other'],
    ['--arch', arch, '--out', out, '--buildx-source-directory', 'missing'], ['--arch', arch, '--out', out, '--buildx-out', join(out, 'buildx')],
    ['--arch', arch, '--out', out, '--base-image-source-directory', 'missing'], ['--arch', arch, '--out', out, '--base-image-out', out]]) {
    const result = f.invoke(['docker-resources-prepare', ...args])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /需要 --arch|--arch 只能是|不支持的选项|需要同时指定 --(?:buildx|base-image)-out|互不包含的专用输出目录/)
    assert.equal(existsSync(out), false)
  }
  const offline = f.invoke(['docker-resources-prepare', '--arch', arch, '--out', out, '--offline'])
  assert.equal(offline.status, 1)
  assert.match(offline.stderr, /离线准备缺少 Docker\/Compose 静态资源/)
  assert.equal(existsSync(out), false)
  assert.equal(existsSync(f.forbidden), false)
})
