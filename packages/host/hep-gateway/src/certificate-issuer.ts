import { execFile } from 'node:child_process'
import { createHash, createPrivateKey, randomBytes, X509Certificate } from 'node:crypto'
import { constants, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gatewayHttps } from '@harness-engineering-platform/hep-business-control/gateway-https'
import { gatewayTlsDirectory } from '@harness-engineering-platform/hep-business-control/gateway-https-control'
import { allocatePublicationScratch, ensurePublicationParent, writeMigrationFile } from '@harness-engineering-platform/hep-context/migration-file'
import { redactInstanceText } from '@harness-engineering-platform/hep-context/redaction'

export type GatewayTlsSettings = NonNullable<ReturnType<typeof gatewayHttps>>
export type Certificate = { cert: string; key: string }
const day = 86_400_000
const exec = promisify(execFile)

export function readPrivateJson<T>(path: string): T | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 128 * 1024) {
    throw new Error('网关证书状态须为平台服务用户独占的普通文件')
  }
  const text = readFileSync(path, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW })
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError()
    return value
  }
  catch { throw new SyntaxError('网关证书状态文件格式无效') }
}

export function inspectCertificate(pair: Certificate, ip: string, authority?: string) {
  const x509 = new X509Certificate(pair.cert)
  if (x509.ca || !x509.checkIP(ip) || !x509.checkPrivateKey(createPrivateKey(pair.key))) {
    throw new Error('网关证书未覆盖固定 IP，或证书和私钥不匹配')
  }
  if (authority && !x509.verify(new X509Certificate(authority).publicKey)) throw new Error('网关证书未由当前内部 CA 签发')
  const from = Date.parse(x509.validFrom), until = Date.parse(x509.validTo)
  return { fingerprint: x509.fingerprint256, from, until, renewAt: from + (until - from) * 2 / 3 }
}

async function command(tool: string, args: string[], signal: AbortSignal, cwd: string) {
  try { await exec(tool, args, { cwd, signal, timeout: tool === 'certbot' ? 150_000 : 15_000, maxBuffer: 512 * 1024 }) }
  catch (error) {
    signal.throwIfAborted()
    const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean }
    if (failure.code === 'ENOENT') throw new Error(`签发依赖未安装或平台服务无法执行 ${tool}`)
    if (failure.killed) throw new Error(`${tool} 签发超时`)
    const detail = redactInstanceText(failure.stderr?.trim() ?? '').split('\n').slice(0, 5).join(' ').slice(0, 650)
    throw new Error(`${tool} 执行失败${detail ? '（' + detail + '）' : ''}`)
  }
}

function readPair(path: string, key: string, cert: string): Certificate {
  return { key: readFileSync(join(path, key), 'utf8'), cert: readFileSync(join(path, cert), 'utf8') }
}

function internalAuthority(assetRoot: string, settings: GatewayTlsSettings) {
  const directory = gatewayTlsDirectory(assetRoot)
  const caFile = join(directory, 'internal-ca.json'), publicCa = join(directory, 'ca.crt')
  let authority: X509Certificate | undefined
  function verifiedCa() {
    const ca = readPrivateJson<Certificate>(caFile)
    if (!ca) throw new Error('入口缺少原内部 CA，请恢复本机状态备份中的 CA')
    const certificate = new X509Certificate(ca.cert)
    if (!certificate.ca || !certificate.checkPrivateKey(createPrivateKey(ca.key))) throw new Error('已保存的内部 CA 证书或私钥无效')
    authority = certificate
    if (Date.parse(certificate.validFrom) > Date.now() || Date.parse(certificate.validTo) <= Date.now()) {
      throw new Error('内部 CA 尚未生效或已过期，请核对时钟、CA 和访问设备信任')
    }
    return { ...ca, until: Date.parse(certificate.validTo) }
  }

  function caStatus(now: number): { caExpiresAt?: string; caFingerprint?: string; warning?: string } {
    if (!authority) return {}
    const until = Date.parse(authority.validTo)
    return { caExpiresAt: new Date(until).toISOString(), caFingerprint: authority.fingerprint256,
      ...(until - now <= 180 * day ? { warning: '请在内部 CA 到期前更换 CA 并更新访问设备信任' } : {}) }
  }

  function publishCa(cert: string) {
    const info = lstatSync(publicCa, { throwIfNoEntry: false })
    if (info && !info.isFile()) throw new Error('内部 CA 公共证书路径须为普通文件')
    if (info && info.size <= 128 * 1024 && readFileSync(publicCa, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }) === cert) return
    writeMigrationFile(assetRoot, publicCa, cert, 0o644)
  }

  async function signInternal(path: string, signal: AbortSignal): Promise<Certificate> {
    if (!lstatSync(caFile, { throwIfNoEntry: false })) {
      if (lstatSync(publicCa, { throwIfNoEntry: false }) || authority || readPrivateJson<{ issuer: string }>(join(directory, 'certificate.json'))?.issuer === 'internal') {
        throw new Error('入口缺少原内部 CA，请恢复 CA 状态后再签发')
      }
      await command('openssl', ['req', '-config', '/dev/null', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
        '-nodes', '-sha256', '-days', '3650', '-subj', '/CN=HEP Business Gateway Internal CA',
        '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
        '-keyout', 'ca.key', '-out', 'ca.crt'], signal, path)
      writeMigrationFile(assetRoot, caFile, JSON.stringify(readPair(path, 'ca.key', 'ca.crt')) + '\n', 0o600, true)
    }
    const ca = verifiedCa()
    const days = Math.min(90, Math.floor((ca.until - Date.now() - 60_000) / day))
    if (days < 1) throw new Error('内部 CA 有效期不足以签发一天的入口证书，请更换 CA 并更新访问设备信任')
    publishCa(ca.cert)
    writeFileSync(join(path, 'signer.key'), ca.key, { mode: 0o600, flag: 'wx' })
    writeFileSync(join(path, 'signer.crt'), ca.cert, { mode: 0o600, flag: 'wx' })
    await command('openssl', ['req', '-config', '/dev/null', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-subj', '/CN=HEP Business Gateway', '-keyout', 'leaf.key', '-out', 'leaf.csr'], signal, path)
    writeFileSync(join(path, 'extensions.cnf'), '[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:' + settings.ip + '\n',
      { mode: 0o600, flag: 'wx' })
    await command('openssl', ['x509', '-req', '-in', 'leaf.csr', '-sha256', '-days', String(days), '-extfile', 'extensions.cnf', '-extensions', 'server',
      '-CA', 'signer.crt', '-CAkey', 'signer.key', '-set_serial', '0x' + randomBytes(16).toString('hex'),
      '-out', 'leaf.crt'], signal, path)
    return readPair(path, 'leaf.key', 'leaf.crt')
  }

  return { trust: () => verifiedCa().cert, caStatus, publishCa, signInternal }
}

export function createCertificateIssuer(assetRoot: string, settings: GatewayTlsSettings) {
  const directory = gatewayTlsDirectory(assetRoot)
  const issuer = settings.issuer
  const identity = issuer.kind === 'internal' ? 'internal' : issuer.directoryUrl
  let webroot: string | undefined

  const internal = internalAuthority(assetRoot, settings)

  async function signPublic(path: string, signal: AbortSignal, active?: string): Promise<Certificate> {
    if (issuer.kind !== 'acme') throw new Error('入口没有配置 ACME 签发')
    const config = join(directory, 'acme')
    ensurePublicationParent(join(config, 'cli.ini'), assetRoot)
    const name = 'hep-ip-' + createHash('sha256').update(settings.ip + '\n' + issuer.directoryUrl).digest('hex').slice(0, 24)
    const live = join(config, 'live', name)
    const cached = () => readPair(live, 'privkey.pem', 'fullchain.pem')
    try {
      const pair = cached(), certificate = inspectCertificate(pair, settings.ip), now = Date.now()
      if (certificate.from <= now && certificate.renewAt > now && certificate.fingerprint !== active) return pair
    } catch { /* 由 ACME 客户端处理不存在或不能复用的签发记录。 */ }
    webroot = path
    await command('certbot', ['certonly', '--config', '/dev/null', '--non-interactive', '--agree-tos', '--no-eff-email',
      '--email', issuer.email, '--server', issuer.directoryUrl, '--required-profile', 'shortlived',
      '--webroot', '--webroot-path', path, '--ip-address', settings.ip, '--cert-name', name, '--force-renewal', '--no-directory-hooks',
      '--config-dir', config, '--work-dir', join(path, 'work'), '--logs-dir', join(path, 'logs')], signal, path)
    return cached()
  }

  return {
    identity, caStatus: internal.caStatus, publishCa: internal.publishCa,
    trust: () => issuer.kind === 'internal' ? internal.trust() : undefined,
    challenge(token: string) {
      if (!webroot || !/^[A-Za-z0-9_-]{1,200}$/u.test(token)) return undefined
      const path = join(webroot, '.well-known', 'acme-challenge', token)
      const info = lstatSync(path, { throwIfNoEntry: false })
      if (!info?.isFile() || info.size > 4096) return undefined
      return readFileSync(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })
    },
    async issue(signal: AbortSignal, active?: string) {
      const scratch = allocatePublicationScratch(assetRoot)
      try { return await (issuer.kind === 'internal' ? internal.signInternal(scratch.path, signal) : signPublic(scratch.path, signal, active)) }
      finally { webroot = undefined; scratch.close() }
    },
  }
}
