import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

export function runtimeRequire(name: string, containerManifest?: string): NodeRequire {
  const selected = containerManifest || process.env.HARNESS_DSH_ENTRY
  const candidates = selected ? [selected] : [
    process.argv[1],
    fileURLToPath(import.meta.url),
    new URL('../../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url).pathname,
  ]
  for (const entry of candidates) {
    if (!entry) continue
    let canonical: string
    try {
      canonical = realpathSync(entry)
    } catch { continue }
    const require = createRequire(canonical)
    const anchors = [require]
    for (const owner of ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-sdk-app', '@deepseek-ai/dsh-agent']) {
      try { anchors.push(createRequire(require.resolve(owner))) } catch {   }
    }
    for (const anchor of anchors) {
      try { anchor.resolve(name) } catch { continue }
      if (!containerManifest && !process.env.HARNESS_DSH_ENTRY) process.env.HARNESS_DSH_ENTRY = canonical
      return anchor
    }
  }
  throw new Error(`Web 路径适配器无法从当前 Runtime${selected ? `（${selected}）` : ''}解析 ${name}；请准备同一锁定 Runtime 的完整依赖`)
}

export async function runtimeModule<T = any>(name: string, containerManifest?: string): Promise<T> {
  return import(pathToFileURL(runtimeRequire(name, containerManifest).resolve(name)).href)
}

export function runtimePackageManifest(name: string, containerManifest?: string) {
  const exported = `${name}/package.json`
  return runtimeRequire(exported, containerManifest).resolve(exported)
}
