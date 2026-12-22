import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { legacyManagementHostBundle, managementHostBundle } from './management-host-bundle.mts'

const require = createRequire(import.meta.url)
const yamlDirectories = ['../platform-support/plugin/node_modules/yaml', '../../../../node_modules/yaml'].map(path => new URL(path, import.meta.url))

export function loadProfileYaml() {
  for (const directory of yamlDirectories) {
    let installed: string
    try { installed = realpathSync(directory) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      continue
    }
    return require(installed) as typeof import('../platform-support/plugin/node_modules/yaml/dist/index.js')
  }
}

interface ProfileRenderingInput {
  templates: {
    'package.json': string
    'cordis.patch.yml': string
    'pnpm-workspace.yaml': string
  }
  webserverPath: string
  managementExecutionPackages?: string
  extensions: { id: string; path: string }[]
  knowledgeIndex: string | null
  manifestSource?: string | null
}

type JsonObject = Map<string, unknown>
const rawJson = (JSON as JSON & { rawJSON(source: string): unknown }).rawJSON
class ProfileManifestError extends Error {}

function mapJsonKeys(source: string, transform: (quotedKey: string) => string) {
  return source.replace(/("(?:[^"\\]|\\[\s\S])*")(\s*:)?/g,
    (token, quotedKey: string, separator?: string) => separator ? transform(quotedKey) + separator : token)
}

export function parseProfileJson(source: string): unknown {
  // 在 JSON.parse 前避免整数形式的属性按 JS 规则重排，数值直接保留原字面量。
  const ordered = mapJsonKeys(source, key => '"_' + key.slice(1))
  return JSON.parse(ordered, (_key, value: unknown, context?: { source: string }) => {
    if (typeof value === 'number') return rawJson(context!.source)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
    return new Map(Object.entries(value).map(([key, item]) => [key.slice(1), item]))
  })
}

function manifestObject(value: unknown, field: string): JsonObject {
  if (!(value instanceof Map)) throw new ProfileManifestError(`平台 Profile ${field} 必须是对象；保留原配置，请先修复。`)
  return value
}

function manifestSection(parent: JsonObject, key: string, field: string): JsonObject {
  if (!parent.has(key)) parent.set(key, new Map())
  return manifestObject(parent.get(key), field)
}

export function mergeProfileManifest(source: string, template: string): string {
  let value: unknown
  try { value = parseProfileJson(source) }
  catch { throw new ProfileManifestError('平台 Profile package.json 格式无效；保留原配置，请先修复。') }
  const manifest = manifestObject(value, 'package.json')
  const dsh = manifestSection(manifest, 'dsh', 'dsh')
  const profile = manifestSection(dsh, 'profile', 'dsh.profile')
  const bundles = profile.has('bundles') ? profile.get('bundles') : []
  if (!Array.isArray(bundles) || bundles.some(bundle => typeof bundle !== 'string')) {
    throw new ProfileManifestError('平台 Profile bundles 必须是字符串列表；保留原配置，请先修复。')
  }
  const required = JSON.parse(template) as {
    name: string
    private: boolean
    dsh: { profile: { patchReload: string; bundles: string[] } }
  }
  const requiredProfile = required.dsh.profile
  const existing = requiredProfile.bundles.includes(managementHostBundle.package)
    ? bundles.filter(bundle => bundle !== legacyManagementHostBundle.package) : bundles
  manifest.set('name', required.name)
  manifest.set('private', required.private)
  if (!manifest.has('dependencies')) manifest.set('dependencies', new Map())
  profile.set('patchReload', requiredProfile.patchReload)
  profile.set('bundles', [...new Set([...requiredProfile.bundles, ...existing])])
  return formatProfileJson(manifest)
}

export function formatProfileJson(value: JsonObject): string {
  const formatted = JSON.stringify(value, (_key, item: unknown) => item instanceof Map
    ? Object.fromEntries([...item].map(([key, value]) => ['_' + key, value]))
    : item, 2)
  return mapJsonKeys(formatted, key => '"' + key.slice(2)) + '\n'
}

function yamlString(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, character =>
    '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'))
}

export function renderProfile({ templates, webserverPath, extensions, knowledgeIndex, manifestSource, managementExecutionPackages }: ProfileRenderingInput) {
  const webserver = yamlString(webserverPath)
  const fill = (template: string) => template.replaceAll('{{HARNESS_PLATFORM_WEBSERVER}}', () => webserver)
  const insertions = extensions.map(({ id, path }) =>
    `\n- insert:\n    - id: ${yamlString(id)}\n      name: ${yamlString(path)}\n      disabled: false\n`)
  const knowledge = knowledgeIndex === null ? '' :
    '\n- insert:\n    - id: harness-offline-knowledge\n      name: "@harness-engineering-platform/hep-delivery/offline-knowledge"' +
    `\n      config:\n        indexPath: ${yamlString(knowledgeIndex)}\n- id: web\n  config:\n    fetchProvider: harness-offline-knowledge\n`
  const execution = managementExecutionPackages ? `
- insert:
    - id: exec-host
      name: ${yamlString(join(managementExecutionPackages, 'dsh-exec-host/lib/index.js'))}
    - id: tool-exec-host
      name: ${yamlString(join(managementExecutionPackages, 'dsh-tool-exec-host/lib/index.js'))}
      config:
        style: switch
        allowHostSwitch: false
    - id: hep-workspace-filesystem
      name: '@harness-engineering-platform/hep-assistant-tools/workspace-runtime'
      inject: [execHosts]
      isolate:
        fs: hep-management-workspace
      config:
        mode: files
    - id: hep-workspace-search
      name: '@harness-engineering-platform/hep-assistant-tools/workspace-runtime'
      isolate:
        subprocess: hep-management-workspace
      config:
        mode: search
    - id: subprocess
      name: '@harness-engineering-platform/hep-assistant-tools/workspace-runtime'
      config:
        mode: terminal
- id: workspace-files
  isolate:
    fs: hep-management-workspace
    subprocess: hep-management-workspace
  config:
    nativeOpen: false
- id: session-controller
  isolate:
    fs: hep-management-workspace
- id: hep-assistant-tools
  inject: [execHosts, toolExecHosts]
` : ''
  const manifestTemplate = fill(templates['package.json'])
  return {
    'package.json': manifestSource === undefined ? manifestTemplate : mergeProfileManifest(manifestSource ?? manifestTemplate, manifestTemplate),
    'harness-platform.patch.yml': fill(templates['cordis.patch.yml']) + insertions.join('') + knowledge + execution,
    'pnpm-workspace.yaml': fill(templates['pnpm-workspace.yaml']),
  }
}

if (import.meta.main) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8')) as ProfileRenderingInput
    process.stdout.write(JSON.stringify(renderProfile(input)))
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = error instanceof ProfileManifestError ? 78 : 1
  }
}
