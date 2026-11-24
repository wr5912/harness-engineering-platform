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

function requireLockedCommand(root: string, command: string, target: string, name: string) {
  if (realpathSync(command) !== command || !lstatSync(command).isFile()
    || !readFileSync(command, 'utf8').split('\n').includes(`# cmd-shim-target=${join(installationRoot, relative(root, target))}`)) {
    throw new Error(`${name} 开发命令入口已变化：${command}`)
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
    requireLockedCommand(root, command, join(link, 'cli.js'), 'Playwright')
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

function assertKnownBacklinks(root: string, targets: string[], links: string[]) {
  const expected = new Set(links)
  for (const link of symlinks(root)) {
    if (expected.has(link)) continue
    let destination: string
    try { destination = realpathSync(link) }
    catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) continue
      throw error
    }
    if (targets.some(target => destination === target || destination.startsWith(target + sep))) {
      throw new Error(`DSH 开发依赖出现未知引用：${link}`)
    }
  }
}

function isDevelopmentDependency(manifest: Record<string, Record<string, unknown>>, name: string, specifier: string) {
  return manifest.devDependencies?.[name] === specifier
    && !['dependencies', 'optionalDependencies', 'peerDependencies'].some(scope => Object.hasOwn(manifest[scope] ?? {}, name))
}

function sdkExclusions(root: string, store: string) {
  const server = lockedPackage(store, '@modelcontextprotocol/server', '2.2.0')
  const adapter = lockedPackage(store, '@modelcontextprotocol/node', '2.0.0', '_@modelcontextprotocol+server@2.2.0_hono@4.13.7')
  const packages = [server, adapter]
  const installedDirectories = readdirSync(store).filter(name => /^@modelcontextprotocol\+(?:node|server)@/.test(name))
  if (installedDirectories.length !== packages.length) throw new Error('DSH MCP 测试 SDK 的安装版本已变化')
  const importer = join(root, 'packages/mcp/mcp-client')
  const manifest = JSON.parse(readFileSync(join(importer, 'package.json'), 'utf8'))
  const links: string[] = []
  for (const [name, version, installed] of [
    ['@modelcontextprotocol/server', '2.2.0', server.installed],
    ['@modelcontextprotocol/node', '2.0.0', adapter.installed],
  ]) {
    if (!isDevelopmentDependency(manifest, name, version)) {
      throw new Error(`DSH MCP SDK 已不再是锁定的测试依赖：${name}`)
    }
    for (const modules of [join(importer, 'node_modules'), join(store, 'node_modules')]) {
      const link = join(modules, name)
      requireLockedLink(link, installed)
      links.push(link)
    }
  }
  const serverPeer = join(adapter.directory, 'node_modules/@modelcontextprotocol/server')
  requireLockedLink(serverPeer, server.installed)
  links.push(serverPeer)
  return { directories: packages.map(pkg => pkg.directory), installed: packages.map(pkg => pkg.installed), links }
}

function esbuildExclusions(store: string, vite: string, nativeName: string, version: string) {
  const esbuild = lockedPackage(store, 'esbuild', version).installed
  const native = lockedPackage(store, nativeName, version).installed
  const viteLink = join(dirname(vite), 'esbuild')
  const nativeLink = join(dirname(esbuild), nativeName)
  requireLockedLink(viteLink, esbuild)
  requireLockedLink(nativeLink, native)
  return { installed: [esbuild, native], links: [viteLink, nativeLink] }
}

function vite6Backlinks(root: string, store: string, vite: string) {
  const workspaces = ['apps/desktop', 'apps/web'].map(workspace => {
    const manifest = JSON.parse(readFileSync(join(root, workspace, 'package.json'), 'utf8'))
    if (!isDevelopmentDependency(manifest, 'vite', '^6.4.3')) {
      throw new Error(`DSH Vite 6 已不再是锁定的开发依赖：${workspace}`)
    }
    return join(root, workspace, 'node_modules/vite')
  })
  // 当前锁中的 React 构建插件和 Vitest 工具也通过 peer 链接消费此 Vite。
  const peers = [
    '@vitejs+plugin-react@4.7.0_supports-color@9.4.0_vite@6.4.3_@types+node@22.20.1_jiti@2.7_2e8c976933f6dbe4442b0b687c6dcc30',
    '@vitest+mocker@4.1.11_vite@6.4.3_@types+node@22.20.1_jiti@2.7.0_lightningcss@1.33.0_tsx@4.23.13_yaml@2.9.0_',
    'vitest@4.1.11_@opentelemetry+api@1.9.1_@types+node@22.20.1_@vitest+coverage-v8@4.1.11_h_34df61de08e4e80f92aceb9dc355b02d',
  ].map(context => join(store, context, 'node_modules/vite'))
  const links = [...workspaces, ...peers]
  for (const link of links) requireLockedLink(link, vite)
  return links
}

function vite8EsbuildExclusions(root: string, store: string, nativeName: string) {
  const vite = lockedPackage(store, 'vite', '8.2.2', '_@types+node@22.20.1_esbuild@0.28.2_jiti@2.7.0_tsx@4.23.13_yaml@2.9.0').installed
  const manifest = JSON.parse(readFileSync(join(vite, 'package.json'), 'utf8'))
  if (manifest.peerDependencies?.esbuild !== '^0.27.0 || ^0.28.0' || manifest.peerDependenciesMeta?.esbuild?.optional !== true
    || ['dependencies', 'optionalDependencies'].some(scope => Object.hasOwn(manifest[scope] ?? {}, 'esbuild'))) {
    throw new Error(`DSH Vite 8 的 esbuild 已不再是锁定的可选对等依赖：${vite}`)
  }

  const compiler = esbuildExclusions(store, vite, nativeName, '0.28.2')
  const [esbuild, native] = compiler.installed
  const hmr = [['packages/boot/hmr', '^0.28.2'], ['vendor/hmr', '^0.28.1']]
  const modules = hmr.map(([directory, range]) => {
    const workspace = join(root, directory)
    const manifest = JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf8'))
    if (!isDevelopmentDependency(manifest, 'esbuild', range)) {
      throw new Error(`DSH HMR 的 esbuild 已不再是锁定的开发依赖：${workspace}`)
    }
    return join(workspace, 'node_modules')
  })
  const hoisted = join(store, 'node_modules')
  const links = [...modules, hoisted].map(directory => {
    const link = join(directory, 'esbuild')
    requireLockedLink(link, esbuild)
    return link
  })
  const nativeLink = join(hoisted, nativeName)
  requireLockedLink(nativeLink, native)
  const commandTargets = links.map(link => [dirname(link), link])
  commandTargets.push([join(vite, 'node_modules'), esbuild])
  const commands = commandTargets.map(([directory, target]) => {
    const command = join(directory, '.bin/esbuild')
    requireLockedCommand(root, command, join(target, 'bin/esbuild'), 'esbuild 0.28.2')
    return command
  })
  return { installed: compiler.installed, links: [...compiler.links, ...links, nativeLink], commands }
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
  const nativeName = `@esbuild/linux-${architecture}`
  const docsEsbuild = esbuildExclusions(store, docsVite.installed, nativeName, '0.21.5')

  const vite6 = lockedPackage(store, 'vite', '6.4.3', '_@types+node@22.20.1_jiti@2.7.0_lightningcss@1.33.0_tsx@4.23.13_yaml@2.9.0').installed
  const vite6Links = vite6Backlinks(root, store, vite6)
  const vite6Esbuild = esbuildExclusions(store, vite6, nativeName, '0.25.12')
  const vite8Esbuild = vite8EsbuildExclusions(root, store, nativeName)
  const sdk = sdkExclusions(root, store)
  // 校验移除实体及 Vite 6 的间接消费者，只遍历一次原生安装树。
  assertKnownBacklinks(root, [...sdk.installed, ...vite6Esbuild.installed, ...vite8Esbuild.installed, vite6],
    [...sdk.links, ...vite6Esbuild.links, ...vite8Esbuild.links, ...vite6Links])

  return [
    ...browserLinks, playwright.directory, playwrightCore.directory,
    ...docsEsbuild.installed, ...docsEsbuild.links, ...vite6Esbuild.installed, ...vite6Esbuild.links,
    ...vite8Esbuild.installed, ...vite8Esbuild.links, ...vite8Esbuild.commands,
    ...sdk.directories, ...sdk.links,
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
