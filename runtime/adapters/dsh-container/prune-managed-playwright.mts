import { lstatSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const root = realpathSync(process.argv[2] ?? '/opt/dsh')
const version = '1.61.1'
const store = join(root, 'node_modules/.pnpm')
const packages = ['playwright', 'playwright-core'].map(name => {
  const directory = join(store, `${name}@${version}`)
  const installed = join(directory, 'node_modules', name)
  if (realpathSync(installed) !== installed || !lstatSync(installed).isDirectory()) {
    throw new Error(`Playwright 开发依赖路径已变化：${installed}`)
  }
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
  if (manifest.name !== name || manifest.version !== version) {
    throw new Error(`Playwright 开发依赖身份已变化：${installed}`)
  }
  return { directory, installed }
})

// 这些入口由当前 DSH 锁中的 Web、基准测试和实验检查器开发依赖及 pnpm 提升生成。
const modules = ['apps/web/node_modules', 'benchmarks/node_modules',
  'packages/experimental/inspector/node_modules', 'node_modules/.pnpm/node_modules']
const aliases = modules.map(relative => {
  const directory = join(root, relative)
  const link = join(directory, 'playwright')
  const command = join(directory, '.bin/playwright')
  if (realpathSync(directory) !== directory || !lstatSync(link).isSymbolicLink()
    || realpathSync(link) !== packages[0].installed) {
    throw new Error(`Playwright 开发链接已变化：${link}`)
  }
  if (realpathSync(command) !== command || !lstatSync(command).isFile()
    || !readFileSync(command, 'utf8').split('\n').includes(`# cmd-shim-target=${join(link, 'cli.js')}`)) {
    throw new Error(`Playwright 开发命令入口已变化：${command}`)
  }
  return { link, command }
})

// 先验证完整布局再解除链接。pnpm 提升的 playwright-core 指向 alpha 版本，保留原样。
for (const { link, command } of aliases) {
  unlinkSync(command)
  unlinkSync(link)
}
for (const { directory } of packages) rmSync(directory, { recursive: true })
