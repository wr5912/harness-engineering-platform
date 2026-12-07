import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))

/** 运行包交付独立 ESM，保留宿主正在使用的原生 DSH 服务身份。 */
export async function buildBusinessHost(destination = root, compiler) {
  const build = compiler ?? (await import('esbuild')).build
  await mkdir(join(destination, 'dist'), { recursive: true })
  await build({
    absWorkingDir: root, entryPoints: ['src/runtime.ts'], outfile: join(destination, 'dist/runtime.js'),
    bundle: true, packages: 'external', platform: 'node', target: 'node24', format: 'esm', legalComments: 'none',
  })
  if (destination !== root) await writeFile(join(destination, 'package.json'), await readFile(join(root, 'package.json')))
}
if (import.meta.main) await buildBusinessHost()
