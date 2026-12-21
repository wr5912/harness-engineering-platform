import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { userHome } from '../../hep-context/contracts/paths.ts'

export const repositoryCredentialReference = /^[a-z][a-z0-9-]{0,63}$/u
const credentialEnvironment = /^HEP_GIT_CREDENTIAL_[A-Z0-9_]{1,100}$/u
const ssh = 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes'

export function repositoryGitEnvironment() {
  return Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !name.startsWith('HEP_GIT_CREDENTIAL_') && name !== 'HEP_GIT_REPOSITORY_ACCESS'))
}

function configuredGrant(reference: string, subject: string, url: string) {
  let grants: Record<string, unknown>
  try { grants = JSON.parse(process.env.HEP_GIT_REPOSITORY_ACCESS ?? '{}') }
  catch { throw new Error('宿主 Git 凭据授权配置无效') }
  if (!grants || typeof grants !== 'object' || Array.isArray(grants)) throw new Error('宿主 Git 凭据授权配置无效')
  const grant = Object.hasOwn(grants, reference) ? grants[reference] as Record<string, unknown> | null : null
  if (!grant || grant.subject !== subject || grant.url !== url || typeof grant.env !== 'string' || !credentialEnvironment.test(grant.env)) {
    throw new Error('此 Git 凭据引用未授权给当前身份和所选远端')
  }
  const file = process.env[grant.env]
  if (!file || /[\r\n]/u.test(file)) throw new Error('此 Git 凭据引用未在宿主就绪')
  return { grant, file }
}

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'"
}

function privateFile(file: string) {
  const info = isAbsolute(file) && lstatSync(file, { throwIfNoEntry: false })
  if (!info || !info.isFile() || realpathSync(file) !== file || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error('Git 凭据引用须指向平台账号独占的实体文件')
  }
  return info
}

function sshIdentity(file: string) {
  privateFile(file)
  return `${ssh} -F /dev/null -o IdentityAgent=none -o IdentitiesOnly=yes -o UserKnownHostsFile=${shellQuote(join(userHome(), '.ssh/known_hosts'))} -i ${shellQuote(file)}`
}

function readToken(file: string) {
  const expected = privateFile(file)
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = fstatSync(fd)
    if (current.dev !== expected.dev || current.ino !== expected.ino || current.size > 16 * 1024 || (current.mode & 0o077) !== 0) {
      throw new Error('Git 凭据文件已变化或大小无效')
    }
    const token = readFileSync(fd, 'utf8').trim()
    if (!token || /\s/u.test(token)) throw new Error('HTTPS Git 凭据文件须包含一个有效令牌')
    return token
  } finally { closeSync(fd) }
}

/** 宿主授权固定身份、传输地址和凭据引用。命令行与仓库登记中均无需携带凭据值。 */
export function repositoryGitAuthentication(url: string, subject: string, reference?: string) {
  if (!reference && subject === 'bootstrap') {
    return { flags: [], env: { ...repositoryGitEnvironment(), GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: ssh } }
  }
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: '/dev/null', LANG: process.env.LANG,
    https_proxy: process.env.https_proxy ?? process.env.HTTPS_PROXY, no_proxy: process.env.no_proxy ?? process.env.NO_PROXY,
    GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO,
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_SSH_COMMAND: `${ssh} -F /dev/null -o IdentityFile=none -o IdentityAgent=none -o UserKnownHostsFile=${shellQuote(join(userHome(), '.ssh/known_hosts'))}`,
  }
  const flags = ['-c', 'http.followRedirects=false', '-c', 'credential.helper=']
  if (!reference) return { flags, env }
  const { grant, file } = configuredGrant(reference, subject, url)
  if (!url.startsWith('https://')) {
    env.GIT_SSH_COMMAND = sshIdentity(file)
    return { flags, env }
  }
  if (typeof grant.username !== 'string' || !/^[a-zA-Z0-9._@-]+$/u.test(grant.username)) {
    throw new Error('HTTPS Git 凭据授权缺少有效的账号名')
  }
  env.HEP_GIT_AUTHORIZATION = 'Authorization: Basic ' + Buffer.from(grant.username + ':' + readToken(file)).toString('base64')
  flags.push('--config-env=http.extraHeader=HEP_GIT_AUTHORIZATION')
  return { flags, env }
}
