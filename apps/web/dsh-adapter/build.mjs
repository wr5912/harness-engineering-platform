import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { dirname, relative, resolve } from 'node:path'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createWorkspaceOperation } from '../../../packages/host/hep-context/contracts/paths.ts'

const arguments_ = process.argv.slice(2)
if (arguments_.length && (arguments_.length !== 2 || arguments_[0] !== '--out-dir' || !arguments_[1])) throw new Error('用法：node build.mjs [--out-dir DIRECTORY]')
const root = dirname(fileURLToPath(import.meta.url))
const outputDirectory = arguments_.length ? resolve(arguments_[1]) : resolve(root, 'lib')
const require = createRequire(import.meta.url)
try { require.resolve('esbuild'); require.resolve('typescript') } catch {
  if (process.env.HEP_OFFLINE === '1') throw new Error('离线模式缺少 Web 构建依赖；请重新打包完整 node_modules')
  const install = spawnSync(process.env.HEP_PNPM || 'pnpm', ['install', '--frozen-lockfile'], { cwd: root, stdio: 'inherit' })
  if (install.status !== 0) throw new Error('Web 路径适配器依赖安装失败')
}
const { build } = await import('esbuild')
const result = await build({
  absWorkingDir: root,
  entryPoints: Object.fromEntries(['index', 'platform-webserver', 'container-webserver', 'container-web-app', 'client-urls-worker']
    .map(name => [name, `src/${name}.ts`])),
  outdir: outputDirectory,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  // 保留相对依赖路径，避免链接到外部 node_modules 时把打包机路径写进 chunk。
  preserveSymlinks: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  legalComments: 'none',
  metafile: true,
  write: false,
  banner: { js: "import { createRequire as __webCreateRequire } from 'node:module'; import { fileURLToPath as __webFilePath } from 'node:url'; import { dirname as __webDirname } from 'node:path'; const require = __webCreateRequire(import.meta.url); const __filename = __webFilePath(import.meta.url); const __dirname = __webDirname(__filename);" },
})
const entries = new Set(Object.entries(result.metafile.outputs).filter(([, info]) => info.entryPoint).map(([path]) => resolve(root, path)))
const outputs = result.outputFiles.map(({ path, contents }) => ({ path, contents, name: relative(outputDirectory, path) }))
const files = outputs.map(file => file.name).sort()
const manifest = 'build.outputs.json'
mkdirSync(outputDirectory, { recursive: true })
const stage = createWorkspaceOperation(resolve(root, '../../..'), 'web-build', outputDirectory)
try {
  // 原子替换文件，避免改写其他目录硬链接所引用的 inode。旧分块继续供运行中的入口使用。
  for (const file of outputs) {
    const staged = resolve(stage, file.name)
    mkdirSync(dirname(staged), { recursive: true })
    mkdirSync(dirname(file.path), { recursive: true })
    writeFileSync(staged, file.contents)
  }
  writeFileSync(resolve(stage, manifest), JSON.stringify({ schemaVersion: 1, files }, null, 2) + '\n')
  const ordered = outputs.sort((left, right) => Number(entries.has(left.path)) - Number(entries.has(right.path)))
  for (const file of ordered) renameSync(resolve(stage, file.name), file.path)
  renameSync(resolve(stage, manifest), resolve(outputDirectory, manifest))
} finally {
  rmSync(stage, { recursive: true, force: true })
}
