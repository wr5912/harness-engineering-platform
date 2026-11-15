import assert from 'node:assert/strict'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { run, writeZipInstaller, zipCreate, zipExtract } from '../fsutil.mts'

test('ZIP交付保留原生链接、空目录与Unix执行权限，并拒绝越界路径', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-zip-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), archive = join(root, 'bundle.zip'), target = join(root, 'target')
  mkdirSync(join(source, 'bin'), { recursive: true }); mkdirSync(join(source, 'empty'))
  writeFileSync(join(source, 'bin/launcher'), '#!/bin/sh\nexit 0\n'); chmodSync(join(source, 'bin/launcher'), 0o750)
  symlinkSync('bin/launcher', join(source, '入口'))
  zipCreate(source, archive)
  assert.deepEqual([...readFileSync(archive).subarray(0, 4)], [80, 75, 3, 4])
  zipExtract(archive, target)
  assert.equal(lstatSync(join(target, 'bin/launcher')).mode & 0o777, 0o750)
  assert.equal(readlinkSync(join(target, '入口')), 'bin/launcher')
  assert.equal(lstatSync(join(target, 'empty')).isDirectory(), true)
  const bad = join(root, 'bad.zip')
  run(process.env.HEP_PYTHON, ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("../escaped","bad");z.close()', bad])
  assert.throws(() => zipExtract(bad, join(root, 'bad-target')), /越界路径/)
})

test('ZIP外层一个安装命令核对摘要、解压并传递平台参数，独立包采用持久安装目录', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-zip-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), archive = join(root, 'platform.zip'), receipt = join(root, 'receipt')
  mkdirSync(source)
  writeFileSync(join(source, 'install.sh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${receipt}'\n`); chmodSync(join(source, 'install.sh'), 0o755)
  zipCreate(source, archive)
  writeZipInstaller(root)
  run(join(root, 'install.sh'), ['--archive', archive, '--port', '18125'])
  assert.equal(readFileSync(receipt, 'utf8'), '--port\n18125\n')
  rmSync(join(source, 'install.sh'))
  writeFileSync(join(source, 'standalone_agent_launcher'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${receipt}'\n`); chmodSync(join(source, 'standalone_agent_launcher'), 0o755)
  const agent = join(root, 'agent.zip')
  zipCreate(source, agent)
  run(join(root, 'install.sh'), ['--archive', agent, '--port', '18552'], { cwd: root })
  assert.equal(readFileSync(receipt, 'utf8'), `install\n--prefix\n${root}/agent\n--port\n18552\n`)
})

test('超过65535项的完整平台资源写入ZIP64中央目录并可解压', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-zip64-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), archive = join(root, 'large.zip')
  mkdirSync(source)
  for (let index = 0; index < 65536; index++) writeFileSync(join(source, String(index)), '')
  zipCreate(source, archive)
  assert.ok(readFileSync(archive).includes(Buffer.from([80, 75, 6, 6])), '包含ZIP64 end of central directory')
  const count = run(process.env.HEP_PYTHON, ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]);print(len(z.infolist()));assert z.testzip() is None', archive])
  assert.equal(Number(count.trim()), 65536)
  zipExtract(archive, join(root, 'extracted'))
  assert.equal(lstatSync(join(root, 'extracted/65535')).isFile(), true)
})
