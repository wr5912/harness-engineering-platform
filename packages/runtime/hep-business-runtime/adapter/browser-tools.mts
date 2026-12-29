import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { runDockerProbe } from '../../../host/hep-context/contracts/docker-probe.ts'
import { defaultAssetRoot } from '../../../host/hep-context/contracts/paths.ts'
import { readDshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'

const adapter = fileURLToPath(new URL('./', import.meta.url))
const programRoot = resolve(adapter, '../../../..')
export const browserToolsLabel = 'io.hep.browser-tools-inputs'
const files = ['Dockerfile.tools', 'apt-mirror.sh', 'browser-deps/package.json', 'browser-deps/package-lock.json',
  'dsh-browser-inspect.mjs', 'dsh-eval-browser.mjs']

export function browserToolsReference(arch: string, root = programRoot) {
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('浏览器工具镜像架构须为 amd64 或 arm64')
  const base = readDshSourceLock(root, { requireIdentity: true }).node_base
  const hash = createHash('sha256').update(base).update('\0').update(arch).update('\0')
  for (const file of files) hash.update(file).update('\0').update(readFileSync(join(root, 'packages/runtime/hep-business-runtime/adapter', file)))
  const fingerprint = hash.digest('hex')
  return { arch, base, fingerprint, tag: `hep-tools-browser:${fingerprint.slice(0, 16)}-${arch}` }
}

export function availableBrowserTools(arch: string, root = programRoot) {
  const reference = browserToolsReference(arch, root)
  const call = spawnSync('docker', ['image', 'inspect', reference.tag], { encoding: 'utf8' })
  if (call.status !== 0) return { ...reference, id: null }
  const [image] = JSON.parse(call.stdout)
  if (image.Os !== 'linux' || image.Architecture !== arch || image.Config.Labels?.[browserToolsLabel] !== reference.fingerprint
    || !/^sha256:[a-f0-9]{64}$/.test(image.Id)) throw new Error('本地浏览器工具镜像的架构或输入摘要不匹配')
  return { ...reference, id: image.Id as string, size: image.Size as number }
}

function localBuildBase(reference: ReturnType<typeof browserToolsReference>): string {
  const call = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}} {{.Architecture}}', reference.base], { encoding: 'utf8' })
  if (call.status !== 0) return reference.base
  const [id, arch] = call.stdout.trim().split(' ')
  if (arch !== reference.arch || !/^sha256:[a-f0-9]{64}$/.test(id)) return reference.base
  // Docker 离线归档可能只保留 digest，给已核对的实体创建工具专用别名。
  const tag = `hep-tools-node-cache:${id.slice(7, 23)}-${arch}`
  const result = spawnSync('docker', ['image', 'tag', id, tag], { stdio: ['ignore', 'ignore', 'inherit'] })
  if (result.status !== 0) throw new Error('无法定位工具构建的已锁定本地 Node 底座')
  return tag
}

function requiresHostNetwork(proxies: string[]) {
  return proxies.filter(name => !name.toLowerCase().startsWith('no_')).some(name => {
    try {
      const host = new URL(process.env[name] ?? '').hostname
      return host === 'localhost' || host === '[::1]' || host.startsWith('127.')
    } catch { return false }
  })
}

function verifyBrowserTools(arch: string, dataRoot: string) {
  const image = availableBrowserTools(arch)
  if (!image.id) throw new Error('请先构建或导入对应架构的浏览器工具镜像')
  const probe = `import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  const title = '目录已就绪';
  await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent('<title>' + title + '</title>'));
  if (await page.title() !== title) throw new Error('浏览器工具固定页面未正确渲染');
  const font = execFileSync('fc-match', ['-f', '%{family}', 'sans-serif:lang=zh-cn'], { encoding: 'utf8' });
  if (!/Noto.*CJK/.test(font)) throw new Error('浏览器工具缺少锁定的中文字体族');
  console.log(JSON.stringify({ title, font, chromium: browser.version(), uid: process.getuid() }));
} finally { await browser.close(); }`;
  const output = runDockerProbe(dataRoot, ['--pull', 'never', '--network', 'none', '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m', '--shm-size', '256m', '--env', 'HOME=/tmp',
    '--platform', `linux/${arch}`, image.id, '--input-type=module', '-e', probe], args => {
    const command = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000 })
    if (command.error || command.status !== 0) throw new Error(`浏览器工具离线探针失败：${command.error?.message ?? command.stderr.trim()}`)
    return command.stdout
  })
  return { ...image, probe: JSON.parse(output) }
}

function buildBrowserTools(arch: string, dataRoot: string, network?: string) {
  const reference = browserToolsReference(arch)
  const apt = process.env.HEP_APT_MIRROR || 'http://deb.debian.org/debian'
  const npm = process.env.HEP_NPM_REGISTRY || 'https://registry.npmjs.org'
  const proxies = ['http_proxy', 'https_proxy', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']
  const command = spawnSync('docker', ['buildx', 'build', '--platform', `linux/${arch}`, '--load',
    ...(network || requiresHostNetwork(proxies) ? ['--network', 'host'] : []),
    '--build-arg', `DSH_NODE_BASE=${localBuildBase(reference)}`, '--build-arg', `DSH_APT_MIRROR=${apt}`, '--build-arg', `DSH_NPM_REGISTRY=${npm}`,
    ...proxies.flatMap(name => ['--build-arg', name]),
    '--label', `${browserToolsLabel}=${reference.fingerprint}`, '-t', reference.tag, '-f', join(adapter, 'Dockerfile.tools'), adapter],
  { stdio: ['ignore', 'inherit', 'inherit'] })
  if (command.error || command.status !== 0) throw new Error(`浏览器工具镜像构建失败：${command.error?.message ?? command.status}`)
  return verifyBrowserTools(arch, dataRoot)
}

async function auditDependencies(args: string[]) {
  const { values } = parseArgs({ args, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, arch: { type: 'string' },
  } })
  if (values.arch !== undefined && values.arch !== 'amd64' && values.arch !== 'arm64') throw new Error('需要 amd64 或 arm64')
  const { auditReleaseRuntimeDependencies } = await import('@harness-engineering-platform/hep-deploy/agent-dependencies')
  return { status: 'passed', ...auditReleaseRuntimeDependencies(resolve(values.root ?? programRoot),
    resolve(values['data-root'] ?? defaultAssetRoot()), { arch: values.arch }) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const requested = process.argv.slice(2)
    const json = requested.includes('--json')
    const [command, ...args] = requested.filter(value => value !== '--json')
    if (command === 'build') {
      const runtime = spawnSync('bash', [join(adapter, 'build-image.sh'), ...args], {
        stdio: ['inherit', json ? 2 : 'inherit', 'inherit'],
      })
      if (runtime.error || runtime.status !== 0) throw new Error(`Runtime 镜像构建失败：${runtime.error?.message ?? runtime.status}`)
      if (json) console.log(JSON.stringify({ status: 'succeeded', role: 'runtime' }))
      process.exit(0)
    }
    const usage = '使用 hep image <build|audit-dependencies|build-tools|verify-tools|inspect-tools|reference-tools> [--arch amd64|arm64] [--json]\n'
      + 'audit-dependencies 单独检查清单中的全部业务智能体，可指定 --data-root 和 --root。'
      + 'build-tools 和 verify-tools 可指定 --data-root。build 可指定 --build-network host。'
    if (!command || command === '--help' || args.includes('--help')) {
      console.log(json ? JSON.stringify({ usage }) : usage)
      process.exit(0)
    }
    if (command === 'audit-dependencies') {
      console.log(JSON.stringify(await auditDependencies(args)))
      process.exit(0)
    }
    if (!['build-tools', 'verify-tools', 'inspect-tools', 'reference-tools'].includes(command)) throw new Error(usage)
    const { values } = parseArgs({ args, options: { arch: { type: 'string' }, 'build-network': { type: 'string' }, 'data-root': { type: 'string' } } })
    const network = values['build-network']
    if (network !== undefined && (network !== 'host' || command !== 'build-tools')) throw new Error(usage)
    const arch = values.arch ?? (process.arch === 'arm64' ? 'arm64' : 'amd64')
    const dataRoot = values['data-root']
    if (dataRoot !== undefined && !['build-tools', 'verify-tools'].includes(command)) throw new Error(usage)
    const identity = command === 'build-tools' ? buildBrowserTools(arch, dataRoot ?? defaultAssetRoot(), network)
      : command === 'verify-tools' ? verifyBrowserTools(arch, dataRoot ?? defaultAssetRoot())
        : command === 'inspect-tools' ? availableBrowserTools(arch) : browserToolsReference(arch)
    console.log(JSON.stringify(identity))
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 2
  }
}
