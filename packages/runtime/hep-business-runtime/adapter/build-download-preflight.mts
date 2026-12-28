import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

function debianTargets(sources: string) {
  return sources.trim().split(/\n\s*\n/u).flatMap(section => {
    const uri = /^URIs:\s+(\S+)\s*$/mu.exec(section)?.[1]
    const suites = /^Suites:\s+([^\n]+)$/mu.exec(section)?.[1].trim().split(/\s+/u) ?? []
    if (!uri || !suites.length) throw Error('Debian 快照声明缺少 URI 或 suite')
    const base = uri.replace(/\/$/u, '')
    return suites.map(suite => new URL(`${base}/dists/${suite}/InRelease`))
  })
}

function npmTarget(lock: { packages: Record<string, { resolved?: string }> }, registry: string) {
  const resolved = Object.values(lock.packages).find(pkg => pkg.resolved?.startsWith('https://registry.npmjs.org/'))?.resolved
  if (!resolved) throw Error('npm 锁未提供可核对的下载输入')
  const relative = new URL(resolved).pathname.slice(1)
  return new URL(relative, registry.endsWith('/') ? registry : registry + '/')
}

function fromSourceLock(lock: string) {
  const matches = lock.matchAll(/tarball:\s+['"]?(https?:\/\/[^\s'"}]+)/gu)
  const hosts = new Map<string, URL>()
  for (const [, raw] of matches) {
    const url = new URL(raw)
    if (!hosts.has(url.origin)) hosts.set(url.origin, url)
  }
  return [...hosts.values()]
}

async function probeDebian(url: URL) {
  const directory = mkdtempSync(join(tmpdir(), 'hep-apt-probe-'))
  try {
    // 使用实际安装依赖的 APT 下载路径，使明文 HTTP 代理和跳转行为一致。
    await run('/usr/lib/apt/apt-helper', ['-o', 'Acquire::Retries=0',
      '-o', 'Acquire::http::Timeout=10', '-o', 'Acquire::https::Timeout=10',
      'download-file', url.href, join(directory, 'InRelease')], { timeout: 12_000, maxBuffer: 65_536 })
  } catch (error) {
    throw Error(`构建网络中的 APT 无法读取 ${url.hostname}${url.pathname}（${(error as NodeJS.ErrnoException).code ?? '下载失败'}）`)
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

async function probe(url: URL) {
  if (!['http:', 'https:'].includes(url.protocol)) throw Error('Runtime 下载源须使用 HTTP 或 HTTPS')
  let response
  try { response = await fetch(url, { signal: AbortSignal.timeout(12_000), headers: { Range: 'bytes=0-0' } }) }
  catch (error) { throw Error(`构建网络无法访问 ${url.hostname}（${(error as Error).name}）`) }
  try {
    if (!response.ok) throw Error(`构建网络访问 ${url.hostname} 得到 HTTP ${response.status}`)
  } finally { await response.body?.cancel() }
}

const local = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
const registry = process.env.DSH_NPM_REGISTRY
if (!registry) throw Error('Runtime 下载预检缺少实际 npm 源')
const debian = debianTargets(local('apt-snapshot.sources'))
const targets = [
  npmTarget(JSON.parse(local('package-lock.json')), registry),
  ...fromSourceLock(local('pnpm-lock.yaml')),
]
if (!/^(?:1|true|yes)$/iu.test(process.env.PIP_NO_INDEX || '') && process.env.DSH_PIP_INDEX_URL) {
  const requirement = /^([a-z0-9_.-]+)==/imu.exec(local('requirements.txt'))?.[1]
  if (requirement) targets.push(new URL(requirement.replaceAll('_', '-') + '/',
    process.env.DSH_PIP_INDEX_URL.replace(/\/?$/u, '/')))
}
const results = await Promise.allSettled([...debian.map(probeDebian), ...targets.map(probe)])
const failures = results.filter(row => row.status === 'rejected')
if (failures.length) throw Error(failures.map(row => row.reason.message).join('。'))
console.log(`构建网络预检通过，已请求 ${results.length} 个锁定来源样本`)
