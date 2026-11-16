import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { prepareDockerResources, validateStaticLinuxExecutable } from '../docker-resources.mts'
import { agentCommand } from '../agent/process.mts'
import { sha256File } from '../manifest.mts'

const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const engineFiles = ['containerd', 'containerd-shim-runc-v2', 'ctr', 'docker', 'dockerd', 'docker-init', 'docker-proxy', 'runc']
function elf(machine = arch, interpreter = false) {
  const bytes = Buffer.alloc(120)
  bytes.writeUInt32BE(0x7f454c46); bytes[4] = 2; bytes[5] = 1
  bytes.writeUInt16LE(machine === 'amd64' ? 62 : 183, 18)
  bytes.writeBigUInt64LE(64n, 32); bytes.writeUInt16LE(56, 54); bytes.writeUInt16LE(1, 56)
  bytes.writeUInt32LE(interpreter ? 3 : 1, 64)
  return bytes
}
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-docker-resources-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), output = join(root, 'output'), unpacked = join(root, 'unpacked')
  mkdirSync(source); mkdirSync(join(unpacked, 'docker'), { recursive: true })
  for (const name of engineFiles) writeFileSync(join(unpacked, 'docker', name), elf(), { mode: 0o755 })
  writeFileSync(join(source, 'docker-compose'), elf(), { mode: 0o755 })
  await agentCommand('tar', ['-czf', join(source, 'docker-29.1.5.tgz'), '-C', unpacked, 'docker'])
  const command = async (name, args, options) => {
    if (basename(name) === 'docker') return 'Docker version 29.1.5, build fixture\n'
    if (basename(name) === 'dockerd') return 'Docker version 29.1.5, build fixture\n'
    if (basename(name) === 'docker-compose') return '5.0.1\n'
    return agentCommand(name, args, options)
  }
  return { root, source, output, unpacked, command }
}

test('官方资源按固定版本与架构下载、校验并形成可直接离线复用的完整目录', async t => {
  const f = await fixture(t), urls = []
  const download = async (url, target) => {
    urls.push(url)
    if (url.endsWith('.sha256')) writeFileSync(target, `${sha256File(join(f.source, 'docker-compose'))}  docker-compose-linux\n`)
    else copyFileSync(join(f.source, url.includes('download.docker.com') ? 'docker-29.1.5.tgz' : 'docker-compose'), target)
  }
  const result = await prepareDockerResources(arch, f.output, { reuseLocal: false, command: f.command, download })
  const machine = arch === 'amd64' ? 'x86_64' : 'aarch64'
  assert.ok(urls.includes(`https://download.docker.com/linux/static/stable/${machine}/docker-29.1.5.tgz`))
  assert.ok(urls.includes(`https://github.com/docker/compose/releases/download/v5.0.1/docker-compose-linux-${machine}.sha256`))
  assert.equal(result.sources.docker.kind, 'official-download')
  assert.equal(result.sources.compose.upstreamSha256, sha256File(join(f.source, 'docker-compose')))
  assert.deepEqual(result.files.map(file => file.path).sort(), ['SHA256SUMS', 'docker-29.1.5.tgz', 'docker-compose', 'manifest.json'].sort())
  const disk = JSON.parse(readFileSync(join(f.output, 'manifest.json'), 'utf8'))
  assert.equal(disk.files.length, 2, '清单不自引用自身摘要')
  assert.equal(disk.files.find(file => file.path === 'docker-compose').mode, 0o755)
  const cached = await prepareDockerResources(arch, f.output, { offline: true, reuseLocal: false, command: f.command, download: async () => assert.fail('离线缓存不得联网') })
  assert.deepEqual(cached, result)
})

test('默认 Docker/Compose 下载复用系统旧 curl 参数并核对摘要，不需要升级宿主工具', async t => {
  const f = await fixture(t), urls = []
  const command = async (name, args, options) => {
    if (name !== 'curl') return f.command(name, args, options)
    assert.equal(args.includes('--retry-all-errors'), false)
    const url = args.at(-1), target = args[args.indexOf('--output') + 1]
    urls.push(url)
    if (url.endsWith('.sha256')) writeFileSync(target, `${sha256File(join(f.source, 'docker-compose'))}  docker-compose-linux\n`)
    else copyFileSync(join(f.source, url.includes('download.docker.com') ? 'docker-29.1.5.tgz' : 'docker-compose'), target)
    return ''
  }
  const result = await prepareDockerResources(arch, f.output, { reuseLocal: false, command })
  assert.equal(urls.length, 3)
  assert.equal(result.sources.compose.upstreamSha256, sha256File(join(f.source, 'docker-compose')))
  assert.deepEqual(result.files.map(file => file.path).sort(), ['SHA256SUMS', 'docker-29.1.5.tgz', 'docker-compose', 'manifest.json'].sort())
})

test('静态 ELF 校验拒绝架构混用、宿主动态加载器和共享库依赖', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-docker-elf-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const binary = join(root, 'binary')
  writeFileSync(binary, elf()); validateStaticLinuxExecutable(binary, arch)
  writeFileSync(binary, elf(arch === 'amd64' ? 'arm64' : 'amd64'))
  assert.throws(() => validateStaticLinuxExecutable(binary, arch), /架构/)
  writeFileSync(binary, elf(arch, true))
  assert.throws(() => validateStaticLinuxExecutable(binary, arch), /动态加载器/)
  const dynamic = Buffer.concat([elf(), Buffer.alloc(16)])
  dynamic.writeUInt32LE(2, 64); dynamic.writeBigUInt64LE(120n, 72); dynamic.writeBigUInt64LE(16n, 96); dynamic.writeBigInt64LE(1n, 120)
  writeFileSync(binary, dynamic)
  assert.throws(() => validateStaticLinuxExecutable(binary, arch), /共享库/)
})

test('已有资源迁移保留来源，损坏缓存不能离线假通过，校验失败不发布目标目录', async t => {
  const f = await fixture(t)
  const result = await prepareDockerResources(arch, f.output, { sourceDirectory: f.source, offline: true, command: f.command })
  const migrated = join(f.root, 'migrated')
  const copied = await prepareDockerResources(arch, migrated, { sourceDirectory: f.output, offline: true, command: f.command })
  assert.deepEqual(copied.sources, result.sources)
  writeFileSync(join(f.output, 'docker-compose'), 'corrupted')
  await assert.rejects(prepareDockerResources(arch, f.output, { offline: true, reuseLocal: false, command: f.command, download: async () => assert.fail('不能联网') }), /离线准备缺少/)
  const invalid = join(f.root, 'invalid')
  writeFileSync(join(f.source, 'docker-compose'), elf(arch, true))
  await assert.rejects(prepareDockerResources(arch, invalid, { sourceDirectory: f.source, offline: true, command: f.command }), /动态加载器/)
  assert.equal(existsSync(join(invalid, 'manifest.json')), false)
})

test('Compose 上游摘要不符和归档中的链接在解包发布前明确失败', async t => {
  const f = await fixture(t)
  await assert.rejects(prepareDockerResources(arch, f.output, { reuseLocal: false, command: f.command, download: async (url, target) => {
    if (url.endsWith('.sha256')) writeFileSync(target, 'a'.repeat(64))
    else copyFileSync(join(f.source, url.includes('download.docker.com') ? 'docker-29.1.5.tgz' : 'docker-compose'), target)
  } }), /官方 SHA-256/)
  symlinkSync('/tmp', join(f.unpacked, 'docker', 'external'))
  await agentCommand('tar', ['-czf', join(f.source, 'docker-29.1.5.tgz'), '-C', f.unpacked, 'docker'])
  await assert.rejects(prepareDockerResources(arch, f.output, { sourceDirectory: f.source, command: f.command }), /链接或特殊文件/)
  assert.equal(existsSync(join(f.output, 'manifest.json')), false)
})
