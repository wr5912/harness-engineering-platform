import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const requirePlatformDependency = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))

export function platformTestDependency(name) {
  return import(pathToFileURL(requirePlatformDependency.resolve(name)).href)
}
