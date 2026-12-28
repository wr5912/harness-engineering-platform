import { readFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import vm from 'node:vm'
import { build, transformSync } from 'esbuild'

export const requireFromWebPackage = createRequire(new URL('../package.json', import.meta.url))

export function registerWebSourceAssets() {
  const sourceRoot = new URL('../src/', import.meta.url).href
  const logo = new URL('../assets/harness-logo.svg', import.meta.url)
  return registerHooks({ load(url, context, next) {
    if (url === logo.href) {
      const dataUrl = `data:image/svg+xml;base64,${readFileSync(logo).toString('base64')}`
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(dataUrl)}` }
    }
    if (url.startsWith(sourceRoot) && url.endsWith('.tsx')) {
      const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'tsx', jsx: 'automatic', format: 'esm', target: 'node24' })
      return { format: 'module', shortCircuit: true, source: code }
    }
    return next(url, context)
  } })
}

export async function loadWebSource(entry) {
  const result = await build({ entryPoints: [new URL(`../src/${entry}`, import.meta.url).pathname], bundle: true, write: false,
    platform: 'node', format: 'cjs', packages: 'external', loader: { '.svg': 'dataurl' } })
  const module = { exports: {} }
  vm.runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require: requireFromWebPackage, Buffer, Headers, URL, URLSearchParams })
  return module.exports
}
