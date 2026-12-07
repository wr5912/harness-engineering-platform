import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const source = path => fileURLToPath(new URL(path, import.meta.url))
const packageRoot = source('./')

/** 平台构建与独立构建调用同一入口，产物只依赖 Node 内建模块与 DSH 声明的浏览器模块。 */
export async function buildBusinessFeedback(outputDirectory = packageRoot, compiler) {
  const build = compiler ?? (await import('esbuild')).build
  const manifest = await readFile(source('./package.json'), 'utf8')
  const { name } = JSON.parse(manifest)
  await mkdir(join(outputDirectory, 'dist'), { recursive: true })
  await build({
    absWorkingDir: packageRoot, entryPoints: [source('./src/runtime.ts')], outfile: join(outputDirectory, 'dist/runtime.js'),
    bundle: true, platform: 'node', target: 'node24', format: 'esm', legalComments: 'none',
  })
  await build({
    absWorkingDir: packageRoot, entryPoints: [source('./src/client.tsx')], outfile: join(outputDirectory, 'dist/client.js'),
    bundle: true, platform: 'browser', target: 'es2022', format: 'cjs', jsx: 'automatic', tsconfigRaw: { compilerOptions: { alwaysStrict: true } }, legalComments: 'none',
    external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'],
    banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(name)},factory:(require)=>{const module={exports:{}};const exports=module.exports;` },
    footer: { js: 'return module.exports;}});' },
  })
  if (outputDirectory !== packageRoot) await writeFile(join(outputDirectory, 'package.json'), manifest)
}

if (import.meta.main) await buildBusinessFeedback()
