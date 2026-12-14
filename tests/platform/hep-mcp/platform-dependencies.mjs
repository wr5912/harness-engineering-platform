import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const requirePlatformDependency = createRequire(new URL('../../../platform/plugin/package.json', import.meta.url))

export function platformTestDependency(name) {
  return import(pathToFileURL(requirePlatformDependency.resolve(name)).href)
}
