import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import { signPlatformUpdateCatalog, verifyPlatformUpdateCatalog } from '../../../packages/host/hep-context/contracts/platform-update-catalog.ts'

test('签名版本目录允许按本机基线依次升级，拒绝篡改和越出发布目录的包', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const first = { version: '0.8.0', arch: 'amd64', from: 'a'.repeat(40), to: 'b'.repeat(40),
    media: 'upgrade-0.8.0.zip', manifestSha256: '1'.repeat(64) }
  const next = { ...first, version: '0.9.0', from: first.to, to: 'c'.repeat(40), media: 'upgrade-0.9.0.zip' }
  const zip = signPlatformUpdateCatalog([first, next], Buffer.from(privateKey))
  const read = value => verifyPlatformUpdateCatalog(value, Buffer.from(publicKey))
  assert.deepEqual(read(zip), [first, next])
  assert.throws(() => read(Buffer.from(zip.toString().replace('0.8.0', '8.0.0'))), /签名不符/)
  assert.throws(() => signPlatformUpdateCatalog([{ ...first, media: '../untrusted.zip' }], Buffer.from(privateKey)), /无效/)
  assert.throws(() => signPlatformUpdateCatalog([first, first], Buffer.from(privateKey)), /重复/)
})
