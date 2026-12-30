import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto'
import { execFile } from 'node:child_process'
import { constants, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const day = 24 * 60 * 60 * 1000
const execute = promisify(execFile)
export type CertificatePair = { cert: string; key: string }

export function readPrivateCertificateFile(file: string): string | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 128 * 1024) {
    throw new Error('网关证书须为平台用户独占的普通文件：' + file)
  }
  return readFileSync(file, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW })
}

export function readPrivateCertificate(file: string): CertificatePair | undefined {
  const content = readPrivateCertificateFile(file)
  return content === undefined ? undefined : JSON.parse(content)
}

export function publishTlsFile(file: string, content: string, mode = 0o600) {
  const temporary = file + '.' + randomBytes(8).toString('hex') + '.tmp'
  try {
    writeFileSync(temporary, content, { mode, flag: 'wx' })
    renameSync(temporary, file)
  } finally { rmSync(temporary, { force: true }) }
}

export function inspectCa(ca: CertificatePair, now: number) {
  const cert = new X509Certificate(ca.cert)
  if (!cert.ca || !cert.checkPrivateKey(createPrivateKey(ca.key))) throw new Error('内部 CA 证书或私钥无效')
  if (Date.parse(cert.validFrom) > now) throw new Error('内部 CA 尚未生效')
  return { cert, until: Date.parse(cert.validTo), fingerprint: cert.fingerprint256 }
}

export function inspectLeaf(pair: CertificatePair, ca: CertificatePair, ip: string, now: number) {
  const root = inspectCa(ca, now)
  const cert = new X509Certificate(pair.cert)
  if (cert.ca || !cert.checkIP(ip) || !cert.checkPrivateKey(createPrivateKey(pair.key))
    || !cert.checkIssued(root.cert) || !cert.verify(root.cert.publicKey)) {
    throw new Error('网关证书的固定 IP、密钥或签发链不匹配')
  }
  const from = Date.parse(cert.validFrom), until = Math.min(root.until, Date.parse(cert.validTo))
  if (from > now || until <= now) throw new Error('网关证书不在有效期内')
  return { ...pair, fingerprint: cert.fingerprint256, until, renewAt: from + (until - from) * 2 / 3 }
}

async function openssl(args: string[], directory: string, signal: AbortSignal) {
  try { await execute('openssl', args, { cwd: directory, signal, timeout: 15000, maxBuffer: 64 * 1024 }) }
  catch (error) {
    signal.throwIfAborted()
    const failure = error as NodeJS.ErrnoException
    if (failure.code === 'ENOENT') throw new Error('平台服务无法执行 OpenSSL')
    throw new Error('OpenSSL 执行失败', { cause: error })
  }
}

export async function issueGatewayCertificate(directory: string, signal: AbortSignal, leaf?: { ca: CertificatePair; ip: string; now: number }) {
  const temporary = mkdtempSync(join(directory, 'issue-'))
  const keyOptions = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-sha256']
  try {
    if (!leaf) {
      await openssl(['req', '-config', '/dev/null', '-x509', ...keyOptions, '-days', '3650',
        '-subj', '/CN=HEP Business Gateway Internal CA', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
        '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', 'gateway.key', '-out', 'gateway.crt'], temporary, signal)
    } else {
      if (inspectCa(leaf.ca, leaf.now).until - leaf.now <= 90 * day) throw new Error('内部 CA 剩余有效期不超过 90 天，请轮换 CA 并更新客户端信任')
      writeFileSync(join(temporary, 'signer.key'), leaf.ca.key, { mode: 0o600 })
      writeFileSync(join(temporary, 'signer.crt'), leaf.ca.cert)
      writeFileSync(join(temporary, 'extensions.cnf'),
        '[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:' + leaf.ip + '\n')
      await openssl(['req', '-config', '/dev/null', '-new', ...keyOptions, '-subj', '/CN=HEP Business Gateway',
        '-keyout', 'gateway.key', '-out', 'gateway.csr'], temporary, signal)
      await openssl(['x509', '-req', '-in', 'gateway.csr', '-sha256', '-days', '90', '-extfile', 'extensions.cnf', '-extensions', 'server',
        '-CA', 'signer.crt', '-CAkey', 'signer.key', '-set_serial', '0x' + randomBytes(16).toString('hex'), '-out', 'gateway.crt'], temporary, signal)
    }
    return { key: readFileSync(join(temporary, 'gateway.key'), 'utf8'), cert: readFileSync(join(temporary, 'gateway.crt'), 'utf8') }
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}
