import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { crc32, deflateRawSync, gzipSync } from 'node:zlib'

const entrypoint = fileURLToPath(new URL('../contracts/source-inspection.ts', import.meta.url))
const digest = data => createHash('sha256').update(data).digest('hex')

function root(t) {
  const directory = mkdtempSync(join(tmpdir(), 'zz-test-source-inspector-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  return directory
}

function inspect(path, env = process.env, executable = entrypoint) {
  const completed = spawnSync(process.execPath, [executable, path], { encoding: 'utf8', timeout: 15_000, env })
  assert.ok(completed.stdout, completed.stderr || String(completed.error))
  return { code: completed.status, stdout: completed.stdout, report: JSON.parse(completed.stdout) }
}

test('现役制品使用的旧命令地址透传来源清点回执和退出码', t => {
  const compatibility = fileURLToPath(new URL('../../hep-compute-variants/tools/inspect-source.mts', import.meta.url))
  const source = root(t)
  writeFileSync(join(source, '.env'), 'SYNTHETIC_LABEL=demo\n')
  const current = inspect(source)
  assert.equal(current.code, 1)
  assert.equal(current.report.status, 'review_required')
  assert.deepEqual(inspect(source, process.env, compatibility), current)
})

function archive(directory, name, content) {
  const path = join(directory, name)
  writeFileSync(path, content)
  return inspect(path)
}

function zip(name, content, { localName = name, method = 0, packed = method === 8 ? deflateRawSync(content) : content, extra = Buffer.alloc(0) } = {}) {
  const centralName = Buffer.from(name), local = Buffer.from(localName), crc = crc32(content)
  const header = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22)
  header.writeUInt32LE(0x04034b50)
  header.writeUInt16LE(20, 4)
  header.writeUInt16LE(0x800, 6)
  header.writeUInt16LE(method, 8)
  header.writeUInt32LE(crc, 14)
  header.writeUInt32LE(packed.length, 18)
  header.writeUInt32LE(content.length, 22)
  header.writeUInt16LE(local.length, 26)
  central.writeUInt32LE(0x02014b50)
  central.writeUInt16LE(0x0314, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0x800, 8)
  central.writeUInt16LE(method, 10)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(packed.length, 20)
  central.writeUInt32LE(content.length, 24)
  central.writeUInt16LE(centralName.length, 28)
  central.writeUInt16LE(extra.length, 30)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + centralName.length + extra.length, 12)
  end.writeUInt32LE(header.length + local.length + packed.length, 16)
  return Buffer.concat([header, local, packed, central, centralName, extra, end])
}

function tarEntry(name, content, type = '0') {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100)
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(content.length.toString(8).padStart(11, '0') + '\0', 124)
  header.write('00000000000\0', 136)
  header.fill(32, 148, 156)
  header.write(type, 156)
  header.write('ustar\x0000', 257)
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148)
  return Buffer.concat([header, content, Buffer.alloc((512 - content.length % 512) % 512)])
}

function pax(key, value) {
  const record = ` ${key}=${value}\n`
  let length = Buffer.byteLength(record) + 1
  while (String(length).length + Buffer.byteLength(record) !== length) length++
  return Buffer.from(String(length) + record)
}

const codes = issues => issues.map(issue => issue.code)

test('目录报告保持内容摘要并检测配置、敏感文件名和链接', t => {
  const dir = root(t), content = '# 示例\n'
  writeFileSync(join(dir, 'AGENTS.md'), content)
  const { code, report } = inspect(dir)
  assert.equal(code, 0)
  assert.equal(report.schema_version, '1.0')
  assert.equal(report.summary.sha256, digest(Buffer.from(`AGENTS.md\0${content}\0`)))
  mkdirSync(join(dir, '.claude'))
  writeFileSync(join(dir, '.claude/settings.json'), JSON.stringify({ hooks: { start: ['do-not-print-hook'] }, permissions: { allow: ['Bash(*)'], deny: [] } }))
  writeFileSync(join(dir, '.env'), 'TOKEN=do-not-print-secret')
  symlinkSync('AGENTS.md', join(dir, 'alias.md'))
  const risky = inspect(dir)
  assert.equal(risky.code, 1)
  assert.ok(codes(risky.report.errors).includes('UNSAFE_MEMBER_TYPE'))
  assert.deepEqual(codes(risky.report.warnings), ['SENSITIVE_FILENAME', 'ACTIVE_HOOKS', 'EMPTY_DENY_RULES', 'BROAD_ALLOW_RULE'])
  assert.doesNotMatch(risky.stdout, /do-not-print-(hook|secret)/)
})

test('ZIP 检查实际压缩配置及两套路径视图，无解包副作用', t => {
  const dir = root(t), content = Buffer.from('{"bypassPermissions":true}')
  const compressed = zip('.claude/settings.json', content, { method: 8 })
  const result = archive(dir, 'config.zip', compressed)
  assert.equal(result.code, 1)
  assert.deepEqual(codes(result.report.warnings), ['DANGEROUS_SETTING'])
  assert.equal(result.report.summary.sha256, digest(compressed))
  const unsafe = archive(dir, 'central.zip', zip('../escape.txt', content))
  assert.equal(unsafe.code, 1)
  assert.ok(codes(unsafe.report.errors).includes('PATH_TRAVERSAL'))
  const local = archive(dir, 'local.zip', zip('okay.txt', content, { localName: '../escape.txt' }))
  assert.equal(local.code, 1)
  assert.ok(codes(local.report.errors).includes('ZIP_FILENAME_MISMATCH'))
  assert.ok(codes(local.report.errors).includes('PATH_TRAVERSAL'))
  assert.ok(!existsSync(join(dir, '.claude')))
  assert.ok(!existsSync(join(dir, 'escape.txt')))
})

test('ZIP 报告拒绝伪造的成员计数、超限目录和不一致的 Unicode 路径', t => {
  const dir = root(t), content = Buffer.from('example'), name = 'okay.txt'
  const incorrectCount = zip(name, content)
  const end = incorrectCount.length - 22
  incorrectCount.writeUInt16LE(2, end + 8)
  incorrectCount.writeUInt16LE(2, end + 10)
  const mismatch = archive(dir, 'count.zip', incorrectCount)
  assert.equal(mismatch.code, 1)
  assert.deepEqual(codes(mismatch.report.errors), ['ZIP_ENTRY_COUNT_MISMATCH'])
  assert.equal(mismatch.report.summary.scan_truncated, true)

  const oversized = zip(name, content)
  oversized.writeUInt32LE(16 * 1024 ** 2 + 1, oversized.length - 10)
  const limited = archive(dir, 'size.zip', oversized)
  assert.equal(limited.code, 1)
  assert.deepEqual(codes(limited.report.errors), ['ZIP_CENTRAL_DIRECTORY_LIMIT'])

  const alternate = Buffer.from('../escape.txt')
  const extra = Buffer.alloc(9 + alternate.length)
  extra.writeUInt16LE(0x7075)
  extra.writeUInt16LE(5 + alternate.length, 2)
  extra[4] = 1
  extra.writeUInt32LE(crc32(Buffer.from(name)), 5)
  alternate.copy(extra, 9)
  const aliases = archive(dir, 'alternate.zip', zip(name, content, { extra }))
  assert.equal(aliases.code, 1)
  assert.deepEqual(codes(aliases.report.errors), ['PATH_TRAVERSAL', 'ZIP_ALTERNATE_PATH'])

  const legacyName = Buffer.from('caf\x82.txt', 'latin1'), unicodeName = Buffer.from('café.txt')
  const legacyExtra = Buffer.alloc(9 + unicodeName.length)
  legacyExtra.writeUInt16LE(0x7075)
  legacyExtra.writeUInt16LE(5 + unicodeName.length, 2)
  legacyExtra[4] = 1
  legacyExtra.writeUInt32LE(crc32(legacyName), 5)
  unicodeName.copy(legacyExtra, 9)
  const cp437 = zip(legacyName, content, { extra: legacyExtra })
  cp437.writeUInt16LE(0, 6)
  cp437.writeUInt16LE(0, cp437.readUInt32LE(cp437.length - 6) + 8)
  const legacy = archive(dir, 'cp437.zip', cp437)
  assert.equal(legacy.code, 0)
  assert.deepEqual(legacy.report.errors, [])
})

test('ZIP 检查 BZIP2 配置，并拒绝输出超出声明或 CRC 不匹配的配置', t => {
  const dir = root(t), name = '.claude/settings.json', content = Buffer.from('{"bypassPermissions":true}')
  const bz2 = Buffer.from('QlpoOTFBWSZTWSovgGAAAAwbgBAAABBAADIj3iogACKPUBo02UFNMjExMR0A4ubciOqEtSOCy83xdyRThQkCovgGAA==', 'base64')
  const inspected = archive(dir, 'bzip2.zip', zip(name, content, { method: 12, packed: bz2 }))
  if (['/usr/bin/bzip2', '/bin/bzip2'].some(existsSync)) {
    assert.equal(inspected.code, 1)
    assert.deepEqual(codes(inspected.report.warnings), ['DANGEROUS_SETTING'])
  } else {
    assert.equal(inspected.code, 2)
    assert.deepEqual(codes(inspected.report.errors), ['ARCHIVE_MEMBER_READ_ERROR'])
  }
  const fabricated = zip(name, content, { method: 8, packed: deflateRawSync(Buffer.alloc(128 * 1024)) })
  const tooLarge = archive(dir, 'declared-size.zip', fabricated)
  assert.equal(tooLarge.code, 2)
  assert.deepEqual(codes(tooLarge.report.errors), ['ARCHIVE_MEMBER_READ_ERROR'])

  const badCrc = zip(name, content, { packed: Buffer.alloc(content.length) })
  const corrupt = archive(dir, 'crc.zip', badCrc)
  assert.equal(corrupt.code, 2)
  assert.deepEqual(codes(corrupt.report.errors), ['ARCHIVE_MEMBER_READ_ERROR'])
  assert.doesNotMatch(corrupt.stdout, /bypassPermissions/)
  assert.ok(!existsSync(join(dir, '.claude')))
})

test('TAR 检查 gzip、PAX 路径、尾随数据与明确拒绝的 XZ', t => {
  const dir = root(t), content = Buffer.from('{"dangerouslySkipPermissions":true}'), end = Buffer.alloc(1024)
  const gz = archive(dir, 'config.tgz', gzipSync(Buffer.concat([tarEntry('.claude/settings.json', content), end])))
  assert.equal(gz.code, 1)
  assert.deepEqual(codes(gz.report.warnings), ['DANGEROUS_SETTING'])
  assert.equal(gz.report.summary.source_kind, 'tar')
  const paxPath = archive(dir, 'pax.tar', Buffer.concat([tarEntry('PaxHeader', pax('path', '../escape.txt'), 'x'), tarEntry('okay.txt', content), end]))
  assert.ok(codes(paxPath.report.errors).includes('PATH_TRAVERSAL'))
  const trailing = archive(dir, 'trailing.tar', Buffer.concat([tarEntry('okay.txt', content), end, Buffer.from('more')]))
  assert.deepEqual(codes(trailing.report.errors), ['TAR_TRAILING_DATA'])
  assert.equal(trailing.report.summary.scan_truncated, true)
  const xz = archive(dir, 'archive.tar.xz', Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0]))
  assert.deepEqual(codes(xz.report.errors), ['TAR_COMPRESSION_UNSUPPORTED'])
  assert.ok(!existsSync(join(dir, 'escape.txt')))
})

test('TAR 流式检查 BZIP2 配置并隔离解码器环境', t => {
  const dir = root(t), path = join(dir, 'config.tar.bz2')
  writeFileSync(path, Buffer.from('QlpoOTFBWSZTWXmOEBUAAF/fkMrAUAH9FAAIQAB+t94qBAAACCAAdCCIaaBoADQA9EDJQ0ADQAAAaPodUcbIIDFEkEL5VQgXFA8CCEBQdMla0VOhLpAI4oxIQTgFmDKmIVcQTkZ+Q5O62Wlq0mrtrjKJD/WySuV4T1LZBGckU7n/Q5CIgH4u5IpwoSDzHCAq', 'base64'))
  const result = inspect(path, { ...process.env, BZIP2: '--version', BZIP: '--license' })
  if (['/usr/bin/bzip2', '/bin/bzip2'].some(existsSync)) {
    assert.equal(result.code, 1)
    assert.deepEqual(codes(result.report.warnings), ['DANGEROUS_SETTING'])
  } else {
    assert.equal(result.code, 2)
    assert.match(result.report.errors[0].message, /缺少系统 BZIP2 解码器/)
  }
  assert.ok(!existsSync(join(dir, '.claude')))
})
