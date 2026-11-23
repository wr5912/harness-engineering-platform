import { lstatSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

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
  return modules.flatMap(relative => {
    const directory = join(root, relative)
    const link = join(directory, 'playwright')
    const command = join(directory, '.bin/playwright')
    requireLockedLink(link, installed)
    if (realpathSync(command) !== command || !lstatSync(command).isFile()
      || !readFileSync(command, 'utf8').split('\n').includes(`# cmd-shim-target=${join(link, 'cli.js')}`)) {
      throw new Error(`Playwright 开发命令入口已变化：${command}`)
    }
    return [command, link]
  })
}

export function pruneManagedDevelopmentPackages(directory = '/opt/dsh', architecture = process.arch) {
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

  // 完整布局校验通过后再改盘。原生包按当前架构移除，保留相邻包与其他版本。
  for (const link of [...browserLinks, docsLink, nativeLink]) unlinkSync(link)
  for (const path of [playwright.directory, playwrightCore.directory, esbuild.installed, esbuildNative.installed]) {
    rmSync(path, { recursive: true })
  }
}

if (import.meta.main) pruneManagedDevelopmentPackages(process.argv[2])
