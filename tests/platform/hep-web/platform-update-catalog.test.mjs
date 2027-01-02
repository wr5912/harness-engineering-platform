import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import { platformInstallationGeneration } from '../../../packages/host/hep-context/contracts/installed-workspace-identity.ts'
import { platformUpdateRequirements, signPlatformUpdateCatalog, verifyPlatformUpdateCatalog } from '../../../packages/host/hep-context/contracts/platform-update-catalog.ts'

test('签名版本目录允许按本机基线依次升级，拒绝篡改和越出发布目录的包', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const requirements = platformUpdateRequirements({
    runtime: { id: 'sha256:' + 'a'.repeat(64), fingerprint: 'sha256:' + 'b'.repeat(64) },
    dshVersion: '0.4.0-rc.1', dshCommit: 'e'.repeat(40), dshLockSha256: 'd'.repeat(64),
    installationGeneration: platformInstallationGeneration, layoutVersion: 3, dataLayoutSha256: 'f'.repeat(64),
  }, '3'.repeat(64))
  const first = { version: '0.8.0', arch: 'amd64', from: 'a'.repeat(40), to: 'b'.repeat(40),
    media: 'upgrade-0.8.0.zip', manifestSha256: '1'.repeat(64), requirements }
  const next = { ...first, version: '0.9.0', from: first.to, to: 'c'.repeat(40), media: 'upgrade-0.9.0.zip' }
  const zip = signPlatformUpdateCatalog([first, next], Buffer.from(privateKey))
  const read = value => verifyPlatformUpdateCatalog(value, Buffer.from(publicKey))
  assert.deepEqual(read(zip), [first, next])
  assert.throws(() => read(Buffer.from(zip.toString().replace('0.8.0', '8.0.0'))), /签名不符/)
  assert.throws(() => signPlatformUpdateCatalog([{ ...first, media: '../untrusted.zip' }], Buffer.from(privateKey)), /无效/)
  assert.throws(() => signPlatformUpdateCatalog([first, first], Buffer.from(privateKey)), /重复/)
  const detailed = { ...first, requirements }
  const signed = signPlatformUpdateCatalog([detailed], Buffer.from(privateKey))
  assert.deepEqual(read(signed), [detailed])
  assert.throws(() => signPlatformUpdateCatalog([{ ...first, requirements: undefined }], Buffer.from(privateKey)), /无效/)
  assert.throws(() => signPlatformUpdateCatalog([{ ...detailed, requirements: { ...requirements, postgres: 'migrate' } }],
    Buffer.from(privateKey)), /无效/)
})
