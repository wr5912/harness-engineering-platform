import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
/** 独立包只使用 Node 构建四个公开入口，不搜索平台源码和相邻依赖。 */
export async function buildBusinessControl(destination = root) {
  await mkdir(join(destination, 'dist'), { recursive: true })
  for (const name of ['contracts', 'core', 'runtime', 'dsh-adapter']) {
    const source = await readFile(join(root, 'src', name + '.ts'), 'utf8')
    const output = stripTypeScriptTypes(source).replaceAll(/(from '\.\/[a-z-]+)\.ts'/g, "$1.js'")
    await writeFile(join(destination, 'dist', name + '.js'), output)
  }
  if (destination !== root) await writeFile(join(destination, 'package.json'), await readFile(join(root, 'package.json')))
}
if (import.meta.main) await buildBusinessControl()
