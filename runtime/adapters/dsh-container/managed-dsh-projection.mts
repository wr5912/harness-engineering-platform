import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

const installationRoot = '/opt/dsh'

function lockedPackage(store: string, name: string, version: string, context = '') {
  const directory = join(store, `${name.replace('/', '+')}@${version}${context}`)
  const installed = join(directory, 'node_modules', name)
  const manifestPath = join(installed, 'package.json')
  if (realpathSync(installed) !== installed || !lstatSync(installed).isDirectory()
    || !lstatSync(manifestPath).isFile()) {
    throw new Error(`DSH 开发依赖路径已变化：${installed}`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest.name !== name || manifest.version !== version) {
    throw new Error(`DSH 开发依赖身份已变化：${installed}`)
  }
  return { directory, installed }
}

function requireLockedLink(link: string, installed: string) {
  if (realpathSync(dirname(link)) !== dirname(link) || !lstatSync(link).isSymbolicLink()
    || realpathSync(link) !== installed) {
    throw new Error(`DSH 开发依赖链接已变化：${link}`)
  }
}

function playwrightLinks(root: string, installed: string) {
  // 这些入口由当前 DSH 锁中的 Web、基准测试和实验检查器开发依赖及 pnpm 提升生成。
  const modules = ['apps/web/node_modules', 'benchmarks/node_modules',
    'packages/experimental/inspector/node_modules', 'node_modules/.pnpm/node_modules']
  return modules.flatMap(moduleDirectory => {
    const directory = join(root, moduleDirectory)
    const link = join(directory, 'playwright')
    const command = join(directory, '.bin/playwright')
    requireLockedLink(link, installed)
    if (realpathSync(command) !== command || !lstatSync(command).isFile()
      || !readFileSync(command, 'utf8').split('\n').includes(`# cmd-shim-target=${join(installationRoot, relative(root, link), 'cli.js')}`)) {
      throw new Error(`Playwright 开发命令入口已变化：${command}`)
    }
    return [command, link]
  })
}

function* symlinks(root: string): Generator<string> {
  const pending = [root]
  while (pending.length) {
    const directory = pending.pop()!
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) pending.push(path)
      if (entry.isSymbolicLink()) yield path
    }
  }
}

function sdkExclusions(root: string, store: string): string[] {
  const server = lockedPackage(store, '@modelcontextprotocol/server', '2.2.0')
  const adapter = lockedPackage(store, '@modelcontextprotocol/node', '2.0.0', '_@modelcontextprotocol+server@2.2.0_hono@4.13.7')
  const packages = [server, adapter]
  const installedDirectories = readdirSync(store).filter(name => /^@modelcontextprotocol\+(?:node|server)@/.test(name))
  if (installedDirectories.length !== packages.length) throw new Error('DSH MCP 测试 SDK 的安装版本已变化')
  const importer = join(root, 'packages/mcp/mcp-client')
  const manifest = JSON.parse(readFileSync(join(importer, 'package.json'), 'utf8'))
  const links = new Set<string>()
  for (const [name, version, installed] of [
    ['@modelcontextprotocol/server', '2.2.0', server.installed],
    ['@modelcontextprotocol/node', '2.0.0', adapter.installed],
  ]) {
    if (manifest.devDependencies?.[name] !== version
      || [manifest.dependencies, manifest.optionalDependencies, manifest.peerDependencies].some(deps => deps && Object.hasOwn(deps, name))) {
      throw new Error(`DSH MCP SDK 已不再是锁定的测试依赖：${name}`)
    }
    for (const modules of [join(importer, 'node_modules'), join(store, 'node_modules')]) {
      const link = join(modules, name)
      requireLockedLink(link, installed)
      links.add(link)
    }
  }
  const serverPeer = join(adapter.directory, 'node_modules/@modelcontextprotocol/server')
  requireLockedLink(serverPeer, server.installed)
  links.add(serverPeer)

  // 检查完整安装树的反向引用，未知消费者须在更新上游锁时重新审查。
  for (const link of symlinks(root)) {
    if (links.has(link)) continue
    let destination: string
    try { destination = realpathSync(link) }
    catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) continue
      throw error
    }
    if (packages.some(({ installed }) => destination === installed || destination.startsWith(installed + sep))) {
      throw new Error(`DSH MCP 测试 SDK 出现未知引用：${link}`)
    }
  }
  return [...packages.map(({ directory }) => directory), ...links]
}

/** 根据冻结布局计算托管发行物的排除项。编译安装树保持只读。 */
export function managedDshExclusions(directory: string, architecture = process.arch): string[] {
  if (architecture !== 'x64' && architecture !== 'arm64') {
    throw new Error(`DSH 开发依赖裁剪不支持架构：${architecture}`)
  }
  const root = realpathSync(directory)
  const store = join(root, 'node_modules/.pnpm')
  const playwright = lockedPackage(store, 'playwright', '1.61.1')
  const playwrightCore = lockedPackage(store, 'playwright-core', '1.61.1')
  const browserLinks = playwrightLinks(root, playwright.installed)

  // Vite 5 供文档站构建，依赖保留在共享编译阶段。全局提升入口属于更新版本。
  const docsVite = lockedPackage(store, 'vite', '5.4.21', '_@types+node@22.20.1_lightningcss@1.33.0')
  requireLockedLink(join(root, 'website/node_modules/vite'), docsVite.installed)
  const esbuild = lockedPackage(store, 'esbuild', '0.21.5')
  const nativeName = `@esbuild/linux-${architecture}`
  const esbuildNative = lockedPackage(store, nativeName, '0.21.5')
  const docsLink = join(dirname(docsVite.installed), 'esbuild')
  const nativeLink = join(dirname(esbuild.installed), nativeName)
  requireLockedLink(docsLink, esbuild.installed)
  requireLockedLink(nativeLink, esbuildNative.installed)

  return [
    ...browserLinks, docsLink, nativeLink,
    playwright.directory, playwrightCore.directory, esbuild.installed, esbuildNative.installed,
    ...sdkExclusions(root, store),
  ].map(path => relative(root, path)).sort()
}

/** 直接流入最终安装目录，保留原生文件模式、相对符号链接和硬链接。 */
export function projectManagedDsh(directory: string, destination: string, architecture = process.arch): void {
  const source = realpathSync(directory)
  const target = resolve(destination)
  if (target === source || target.startsWith(source + sep)) throw new Error('托管 DSH 成品须写入独立目录')
  const exclusions = managedDshExclusions(source, architecture)
  mkdirSync(target)
  try {
    execFileSync('bash', ['-o', 'pipefail', '-c', String.raw`
      source=${"$"}1 target=${"$"}2
      shift 2
      tar --no-wildcards --anchored -C "$source" "$@" -cf - . | tar -C "$target" -xf -
    `, 'managed-dsh-projection', source, target, ...exclusions.map(path => `--exclude=./${path}`)], { stdio: 'inherit' })
    for (const path of exclusions) {
      if (lstatSync(join(target, path), { throwIfNoEntry: false })) throw new Error(`托管 DSH 成品仍带有开发依赖：${path}`)
    }
  } catch (error) {
    rmSync(target, { recursive: true, force: true })
    throw error
  }
}

if (import.meta.main) projectManagedDsh(process.argv[2]!, process.argv[3]!)
