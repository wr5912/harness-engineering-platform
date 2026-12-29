import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { dump, load, DEFAULT_SCHEMA, Type } from 'js-yaml'
import platformCatalog from '@harness-engineering-platform/hep-context/plugin-catalog-data' with { type: 'json' }
import { configPath, configuredServers, readEnvironment, readStandaloneConfig, runtimeRoot, validateStandaloneConfig, writeStandaloneConfig, type StandaloneConfig } from './config.mts'
import { migrateStandaloneConnections, missingStandaloneMcpServers } from '@harness-engineering-platform/hep-mcp/standalone-connections'
import { mcpConnectionsFromPatches } from '@harness-engineering-platform/hep-mcp/harness-connections'
import { isPlatformGroupReference } from '../../../../host/hep-context/contracts/mcp-group-reference.ts'
import { projectStandaloneBoundary } from '@harness-engineering-platform/hep-deploy/standalone-projection'
import { parseHarnessRuntime } from '../../../../host/hep-assets/contracts/harness-runtime-config.ts'
import { projectHarnessPresets } from '../../../../host/hep-assets/contracts/harness-preset-projection.ts'
import { runtimeInstallationClosure, projectRuntimePackages } from '../runtime-packages.mjs'
import { redactText } from '../../../../host/hep-context/contracts/redaction.ts'
import { nativeStandaloneProfile, readNativeStandalonePaths, standaloneSourcePatches, type NativeStandalonePaths } from './source.mts'
import { compatibleProfileBundles, linkManagedProfileBundles, linkProfileBundle, managedProfileBundles } from '../profile-bundles.mts'

const patchSchema = DEFAULT_SCHEMA.extend(new (Type as any)('tag:yaml.org,2002:js', { kind: 'scalar', construct: (value: string) => ({ __dshExpression: value }), represent: (value: any) => value.__dshExpression, predicate: (value: any) => Boolean(value && typeof value === 'object' && typeof value.__dshExpression === 'string') }))
const forbidden = /(?:harness-platform|harness-business-runtime|harness-model-runtime|business-runtime\.js|platform-mcp-manager|business\/mcp-manager|\/business-control\/)/
const historicalProviderIds = ['identity', 'assessment', 'policy'].flatMap(domain => ['local', 'http'].map(mode => `hep-${domain}-${mode}`))
const historicalBusinessPackages = ['business-host', 'business-control', 'business-feedback']
const platformIds = new Set([...platformCatalog.nodes.map(node => node.name), ...historicalProviderIds])
const platformPackages = new Set([...Object.keys(platformCatalog.packages),
  ...[...historicalProviderIds, ...historicalBusinessPackages].map(name => '@harness-engineering-platform/' + name)])
const platformArtifacts = [...new Set([
  'opt/harness-native-mcp/index.mjs',
  'business/host/dist/runtime.js',
  'business/control/dist/dsh-adapter.js',
  'business/control/dist/runtime.js',
  'business/feedback/dist/runtime.js',
  'business/feedback/dist/client.js',
  ...historicalProviderIds.map(id => `packages/provider/${id}/lib/index.js`),
  ...platformCatalog.nodes.flatMap(({ id, name, output }) => [output, dirname(output) + '/index.js',
    ...(id.startsWith('R') || id === 'C02' ? [`business/packages/${name}/lib/index.js`] : [])]),
])]

function platformDeclaration(id: unknown, name: unknown): boolean {
  if (typeof id === 'string' && platformIds.has(id)) return true
  if (typeof name !== 'string') return false
  if (platformIds.has(name)) return true
  if (name.startsWith('@')) return platformPackages.has(name.split('/').slice(0, 2).join('/'))
  let path = name
  if (name.startsWith('file:')) {
    try { path = fileURLToPath(name) } catch { return false }
  }
  return platformArtifacts.some(artifact => path === artifact || path.endsWith('/' + artifact))
}

export function projectManagedPatch(text: string): any[] {
  const rows = load(text, { schema: patchSchema }) as any[]
  if (!Array.isArray(rows)) throw new Error('业务 Profile Patch 必须是数组')
  function project(row: any): any {
    if (!row || typeof row !== 'object') throw new Error('业务 Profile 条目无效')
    if (platformDeclaration(row.id, row.name) || /^(?:agent-default-model|llm-deepseek|llm-deepseek-account|llm-pi-ai)$/.test(row.id || '')
      || forbidden.test(`${row.id || ''} ${row.name || ''}`) || row.id === 'mcp-session-manager' || /mcp-manager\.(?:m?js|ts)$/.test(row.name || '')) return undefined
    const value = { ...row }
    if (value.insert) { value.insert = value.insert.map(project).filter(Boolean); if (!value.insert.length && Object.keys(value).length === 1) return undefined }
    return value
  }
  return rows.map(project).filter(Boolean)
}
function nativeRoot(root: string) { return existsSync(join(root, 'harness/harness.yaml')) ? join(root, 'harness') : join(root, 'assets') }
function nativeDsh(root: string, name: string) { return join(nativeRoot(root), existsSync(join(root, 'harness/harness.yaml')) ? 'dsh' : '', name) }
function modelPatchPath(root: string, home: string, profile: 'web' | 'sdk' = 'web') {
  const declaration = join(nativeRoot(root), 'harness.yaml')
  const native = existsSync(declaration) ? readNativeStandalonePaths(readFileSync(declaration, 'utf8'), profile) : undefined
  return native?.home === 'dsh-home' ? join(home, 'standalone/model.patch.yml') : join(home, 'profiles', profile, 'cordis.patch.yml')
}
function runtimeDirectory(root: string) { return process.env.STANDALONE_RUNTIME || join(root, 'runtime') }
function seedDirectory(root: string) { return join(root, existsSync(join(root, 'config/seed')) ? 'config/seed' : 'config-seed') }

function projectStandaloneFile(source: string, target: string, root: string, copyManifest: boolean) {
  const result = /\.[mc]?js$/.test(source) ? projectStandaloneBoundary(readFileSync(source, 'utf8'), root) : undefined
  if (result?.changed) write(target, result.content)
  else if (copyManifest && basename(source) === 'package.json') cpSync(source, target)
  else symlinkSync(source, target)
}

function prepareNativeAssets(root: string, home: string, native?: NativeStandalonePaths) {
  if (!existsSync(join(root, 'harness/harness.yaml'))) return
  const bundle = join(home, 'standalone/native-bundle')
  const managed = join(home, 'standalone/managed')
  const presets = native ? join(bundle, 'presets') : join(home, 'standalone/presets')
  function project(source: string, target: string) {
    mkdirSync(target, { recursive: true })
    for (const name of readdirSync(target)) rmSync(join(target, name), { recursive: true, force: true })
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const from = join(source, entry.name), to = join(target, entry.name)
      if (entry.isDirectory()) project(from, to)
      else if (entry.isFile()) projectStandaloneFile(from, to, root, Boolean(native))
    }
  }
  if (native) {
    const { manifest, name } = nativeStandaloneProfile(nativeRoot(root), native)
    project(join(nativeRoot(root), native.bundle), bundle)
    const profileHome = join(home, 'profiles', basename(native.profileDirectory))
    const bundled = join(profileHome, 'harness-bundle'), modules = join(profileHome, 'node_modules')
    linkProfileBundle(modules, name, bundled, true)
    linkManagedProfileBundles(modules, managedProfileBundles(manifest), join(bundled, 'plugins'))
    const source = readFileSync(join(nativeRoot(root), native.bundlePatch), 'utf8')
    const patch = join(bundle, 'cordis.patch.yml')
    rmSync(patch, { force: true })
    write(patch, dump(projectManagedPatch(source), { schema: patchSchema, noRefs: true, lineWidth: -1 } as any))
  } else {
    project(nativeDsh(root, 'managed'), managed)
    symlinkSync(join(home, 'profiles/node_modules'), join(managed, 'node_modules'), 'dir')
  }
  const contract = parseHarnessRuntime(readFileSync(join(nativeRoot(root), 'harness.yaml'), 'utf8'))
  if (contract) {
    rmSync(presets, { recursive: true, force: true })
    projectHarnessPresets(nativeRoot(root), presets, contract, join(runtimeDirectory(root), 'model-binding-runtime.js'))
  } else if (!native) project(nativeDsh(root, 'presets'), presets)
}
function prepareSdkExample(root: string, home: string) {
  const app = join(home, 'standalone/sdk-app')
  mkdirSync(app, { recursive: true })
  cpSync(join(nativeRoot(root) === join(root, 'assets') ? root : nativeRoot(root), 'sdk/example.ts'), join(app, 'example.ts'))
  write(join(app, 'package.json'), JSON.stringify({ private: true, type: 'module', peerDependencies: { '@deepseek-ai/dsh-sdk-client': '*' } }) + '\n')
  if (!existsSync(join(app, 'node_modules'))) symlinkSync(join(home, 'profiles/node_modules'), join(app, 'node_modules'), 'dir')
}
function write(path: string, content: string, mode = 0o600) { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, content, { mode }) }
function prepareRuntimePackages(home: string, anchor: string, runtime: string, sdk: boolean) {
  projectRuntimePackages(join(home, 'profiles/node_modules'), runtimeInstallationClosure(anchor, process.env.STANDALONE_DEPENDENCIES_ROOT ?? runtime, sdk ? ['@deepseek-ai/dsh-sdk-client'] : []))
}

function writeWebConnection(profileDir: string, connection: string, runtime: string) {
  const require = createRequire(join(profileDir, 'package.json'))
  const manifest = require.resolve('@deepseek-ai/dsh-client-connection/package.json')
  const native = JSON.parse(readFileSync(manifest, 'utf8'))
  const client = native.exports['./client']
  write(join(connection, 'package.json'), JSON.stringify({ name: native.name, private: true, type: 'module',
    exports: { '.': './index.mjs', './client': './client.browser.js' }, dsh: { client: native.dsh.client } }) + '\n')
  write(join(connection, 'index.mjs'), `export * from ${JSON.stringify(pathToFileURL(join(runtime, 'standalone-connection.js')).href)};\n`)
  const browserEntry = join(connection, 'client.browser.js')
  if (!existsSync(browserEntry)) symlinkSync(join(dirname(manifest), typeof client === 'string' ? client : client.default), browserEntry)
}

function writeProfileManifest(profileDir: string, sourceManifest: string, sdk: boolean) {
  const bundles = ['@deepseek-ai/dsh-base', sdk ? '@deepseek-ai/dsh-sdk-app' : '@deepseek-ai/dsh-web-app']
  let dependencies: Record<string, string> | undefined
  if (existsSync(sourceManifest)) {
    const source = JSON.parse(readFileSync(sourceManifest, 'utf8'))
    const names = managedProfileBundles(source)
    linkManagedProfileBundles(join(profileDir, 'node_modules'), names)
    if (names.length) dependencies = Object.fromEntries(names.map(name => [name, source.dependencies[name]]))
    bundles.push(...names)
  }
  write(join(profileDir, 'package.json'), JSON.stringify({
    name: 'standalone-agent-profile', private: true, dependencies,
    dsh: { profile: { bundles, patchReload: 'startup' } },
  }, null, 2) + '\n')
}

export function generateProfile(config: StandaloneConfig, home: string, root: string, updateModel = true) {
  const harnessFile = join(nativeRoot(root), 'harness.yaml')
  const harness = existsSync(harnessFile) ? readFileSync(harnessFile, 'utf8') : undefined
  const access = harness ? (load(harness) as any)?.standalone?.web?.access : undefined
  if (config.profile !== 'sdk' && access !== undefined && access !== 'anonymous-lan') throw new Error('Harness standalone.web.access 只支持 anonymous-lan')
  const profile = config.profile ?? 'web'
  const native = harness ? readNativeStandalonePaths(harness, profile) : undefined
  const runtimeSource = native ? join(nativeRoot(root), native.profilePatch) : join(nativeDsh(root, 'managed'), config.profilePatch)
  const business = projectManagedPatch(readFileSync(runtimeSource, 'utf8'))
  const sdk = config.profile === 'sdk'
  const profileDir = join(home, 'profiles', profile)
  const connection = join(home, 'standalone/connection')
  if (!sdk) writeWebConnection(profileDir, connection, runtimeDirectory(root))
  const sdkBase = sdk ? load(readFileSync(join(runtimeDirectory(root), 'sdk-profile.patch.yml'), 'utf8'), { schema: patchSchema }) as any[] : []
  const runtimePatch = [
    { id: 'agent-preset-registry', config: { default: config.presetId } },
    // 独立 Web 由启动器重新装配配置，重启时才应用当前 HOME 的变更。
    ...(!sdk ? [{ id: 'hmr', disabled: true }, { id: 'authentication-token', disabled: true }] : []),
    { insert: [
      { id: 'legacy-prompt-variables', name: join(runtimeDirectory(root), 'runtime-compat/index.ts') },
      { id: 'standalone-agent', name: join(runtimeDirectory(root), 'standalone-plugin.js'), config: { home, root } },
      ...(sdk ? [
        { id: 'standalone-mcp-server', name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port: 0 } },
        { id: 'standalone-connection', name: '@deepseek-ai/dsh-client-connection' },
        { id: 'standalone-workspace', name: '@deepseek-ai/dsh-workspace' },
        { id: 'standalone-settings', name: '@deepseek-ai/dsh-api-settings-controller' },
        { id: 'harness-sdk-preset', name: join(runtimeDirectory(root), 'sdk-preset.mts'), config: { presetId: config.presetId } },
      ] : [
        { id: 'authentication-token', disabled: true },
        { id: 'connection', name: join(connection, 'index.mjs'), disabled: false, inject: ['webStartup'], config: { trustedHosts: { __dshExpression: 'ctx.webStartup.trustedHosts' } } },
        { id: 'webserver', name: join(runtimeDirectory(root), 'web/container-webserver.mjs'), disabled: false, inject: ['webStartup'], config: { host: process.env.STANDALONE_WEB_BIND_HOST ?? { __dshExpression: "ctx.webStartup.host ?? '127.0.0.1'" }, port: { __dshExpression: 'ctx.webStartup.port ?? 3080' } } },
        { id: 'web-runtime', name: join(runtimeDirectory(root), 'web/container-web-app.mjs'), disabled: false, inject: ['webStartup'], config: {
          openBrowser: false, printUrl: false, surfaceContext: true,
          publicUrl: { __dshExpression: 'ctx.webStartup.publicUrl' },
        } },
      ]),
    ] },
  ]
  if ((config.offlineKnowledge as any)?.indexPath) runtimePatch.push(
    { insert: [{ id: 'harness-offline-knowledge', name: join(runtimeDirectory(root), 'standalone-knowledge.js'), config: config.offlineKnowledge }] } as any,
    { id: 'web', config: { fetchProvider: 'harness-offline-knowledge' } } as any,
  )
  write(join(home, 'standalone/runtime.patch.yml'), dump([...sdkBase, ...business, ...runtimePatch], { schema: patchSchema, noRefs: true, lineWidth: -1 } as any))
  if (native?.home === 'dsh') {
    const { manifest } = nativeStandaloneProfile(nativeRoot(root), native)
    manifest.dsh.profile.bundles = compatibleProfileBundles(manifest.dsh.profile.bundles)
    write(join(profileDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  } else if (!native) {
    writeProfileManifest(profileDir, join(nativeDsh(root, 'managed'), 'web-profile.package.json'), sdk)
  }
  if (updateModel) write(modelPatchPath(root, home, config.profile), dump(config.modelPatch, { schema: patchSchema, noRefs: true, lineWidth: -1 } as any))
}
export function initializeStandalone({ root = runtimeRoot(), home = process.env.DSH_HOME || '/var/lib/dsh', installAnchor = '/opt/dsh/apps/cli/package.json' } = {}) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const seedFile = join(seedDirectory(root), 'standalone.json')
  const initialized = existsSync(configPath(home)) && existsSync(join(home, 'standalone/initialized.json'))
  const value = JSON.parse(readFileSync(initialized ? configPath(home) : seedFile, 'utf8'))
  const validated = validateStandaloneConfig(value)
  const harness = join(nativeRoot(root), 'harness.yaml')
  const native = existsSync(harness) ? readNativeStandalonePaths(readFileSync(harness, 'utf8'), validated.profile ?? 'web') : undefined
  const sourcePatches = (patch: string) => standaloneSourcePatches(nativeRoot(root), nativeDsh(root, 'managed'), patch, native)
  prepareNativeAssets(root, home, native)
  if (initialized) {
    prepareRuntimePackages(home, installAnchor, runtimeDirectory(root), validated.profile === 'sdk')
    const current = migrateStandaloneConnections(value, sourcePatches(validated.profilePatch), () =>
      existsSync(seedFile) ? JSON.parse(readFileSync(seedFile, 'utf8')).mcp?.servers ?? [] : [])
    const config = current !== value || !current.mcp?.sharedToken
      ? writeStandaloneConfig(validateStandaloneConfig(current), home) : validated
    if (current.profile === 'sdk') prepareSdkExample(root, home)
    generateProfile(config, home, root, false)
    return { initialized: false }
  }
  const initial = validateStandaloneConfig(migrateStandaloneConnections(value, sourcePatches(validated.profilePatch), () => value.mcp?.servers ?? []))
  const seed = existsSync(configPath(home)) ? readStandaloneConfig(home) : initial
  const modelFile = modelPatchPath(root, home, seed.profile)
  seed.modelPatch = existsSync(modelFile) ? load(readFileSync(modelFile, 'utf8'), { schema: patchSchema }) as unknown[] : initial.modelPatch
  const connections = mcpConnectionsFromPatches(sourcePatches(seed.profilePatch))
  const nativeServers = connections.servers.filter(server =>
    !isPlatformGroupReference(server) || !seed.mcp.groups.some(group => group.id === server.id))
  seed.mcp.servers.push(...missingStandaloneMcpServers(nativeServers, seed.mcp.servers, () => initial.mcp.servers))
  prepareRuntimePackages(home, installAnchor, runtimeDirectory(root), seed.profile === 'sdk')
  const saved = writeStandaloneConfig(seed, home)
  const secret = join(seedDirectory(root), 'environment.llm-api-key')
  if (!existsSync(join(home, 'standalone/environment.llm-api-key'))) write(join(home, 'standalone/environment.llm-api-key'), existsSync(secret) ? readFileSync(secret, 'utf8') : '{}\n')
  generateProfile(saved, home, root)
  if (seed.profile === 'sdk') prepareSdkExample(root, home)
  write(join(home, 'standalone/initialized.json'), JSON.stringify({ agentId: seed.agentId, experimentId: seed.experimentId, sourceDigest: seed.sourceDigest, initializedAt: new Date().toISOString() }) + '\n')
  return { initialized: true }
}
export async function configureStandalone(file: string | Record<string, unknown>, { root = runtimeRoot(), home = process.env.DSH_HOME || '/var/lib/dsh' } = {}) {
  const previous = readStandaloneConfig(home)
  const nativeModelPatch = load(readFileSync(modelPatchPath(root, home, readStandaloneConfig(home).profile), 'utf8'), { schema: patchSchema })
  if (Array.isArray(nativeModelPatch)) previous.modelPatch = nativeModelPatch
  const supplied = typeof file === 'string' ? JSON.parse(readFileSync(file === '/dev/stdin' ? 0 : file, 'utf8')) : file
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied) || Object.keys(supplied).some(key => !['modelPatch', 'defaultModel', 'mcp', 'environment'].includes(key))) throw new Error('重新配置只接受 modelPatch、defaultModel、mcp 与 environment')
  const next = validateStandaloneConfig({ ...previous, ...supplied, environment: undefined })
  if (supplied.defaultModel) {
    const defaultRow = next.modelPatch.find((row: any) => row.id === 'agent-default-model') as any
    if (defaultRow) defaultRow.config = supplied.defaultModel
    else next.modelPatch.push({ id: 'agent-default-model', config: supplied.defaultModel })
  }
  const { validateConfiguration } = await import(pathToFileURL(join(runtimeDirectory(root), 'standalone-plugin.js')).href)
  validateConfiguration({ ...next.mcp, servers: configuredServers(next) })
  if (supplied.environment) {
    if (Object.entries(supplied.environment).some(([key, value]) => !/^[A-Z][A-Z0-9_]*$/.test(key) || typeof value !== 'string')) throw new Error('模型环境凭据格式无效')
    write(join(home, 'standalone/environment.llm-api-key'), JSON.stringify({ ...readEnvironment(join(home, 'standalone/environment.llm-api-key')), ...supplied.environment }, null, 2) + '\n')
  }
  const saved = writeStandaloneConfig(next, home)
  generateProfile(saved, home, root, supplied.modelPatch !== undefined || supplied.defaultModel !== undefined)
  return { configured: true, restartRequired: next.profile !== 'sdk' }
}
function updateMcpAddress(server: any, url: string) {
  let address: URL
  try { address = new URL(url) } catch { throw new Error('MCP 地址必须是 HTTP(S) URL') }
  if (!['http:', 'https:'].includes(address.protocol)) throw new Error('MCP 地址必须是 HTTP(S) URL')
  if (server.specUrl) {
    for (const field of ['specUrl', 'apiKey', 'authType', 'authHeader', 'credentialRef', 'login', 'loginUrl', 'loginUsername', 'loginPassword', 'loginTokenPath', 'insecureSkipVerify', 'headers', 'managementUrl', 'managementToken']) delete server[field]
  }
  server.url = url
}

function updateMcpConnection(server: any, { url, token }: { url?: string; token?: string }) {
  if (server.specUrl && url === undefined) throw new Error(`${server.id}: 旧 OpenAPI 连接需先在平台 MCP 管理中接入，并提供发布后的 MCP URL；仅更新 Token 无法迁移`)
  if (url !== undefined) updateMcpAddress(server, url)
  if (token === undefined) return
  if (/[\r\n]/.test(token)) throw new Error('MCP Token 不能包含换行')
  server.headers = (server.headers || []).filter((header: any) => header.name.toLowerCase() !== 'authorization')
  if (token) server.headers.push({ name: 'Authorization', value: token.startsWith('Bearer ') ? token : `Bearer ${token}` })
}
export async function configureMcpConnection(input: { id: string; url?: string; token?: string }, options: { root?: string; home?: string } = {}) {
  if (!input.id || input.url === undefined && input.token === undefined) throw new Error('请指定 MCP 连接 ID 及地址或 Token')
  const mcp = readStandaloneConfig(options.home).mcp
  const server = mcp.servers.find(server => server.id === input.id)
  if (!server) throw new Error('MCP 连接 ID 不存在，请核对已登记 DSH HOME 下 standalone/config.json 的 mcp.servers[].id')
  updateMcpConnection(server, input)
  return configureStandalone({ mcp }, options)
}

type ConfigurePrompt = (prompt: string, secret?: boolean) => Promise<string>

async function editInteractiveModel(current: StandaloneConfig, patch: any[], environment: Record<string, string>, ask: ConfigurePrompt) {
  const defaultRow = patch.find(row => row.id === 'agent-default-model')
  const selected = { ...(defaultRow?.config ?? current.defaultModel ?? {}) }
  const pi = patch.find(row => row.id === 'llm-pi-ai')?.config?.providers
  const provider = selected.provider === 'deepseek-official' ? patch.find(row => row.id === 'llm-deepseek')?.config : pi?.[selected.provider]
  if (!provider) {
    console.log(current.profile === 'sdk' ? '当前未配置 API 模型，请使用 ./dsh-dev configure --config-file <JSON> 提供模型配置。' : '当前智能体未使用可配置的 API 模型；原生 DSH 设置页面仍可新增模型。')
    return
  }

  const nextUrl = await ask(`模型服务地址（留空保留 ${typeof provider.baseURL === 'string' ? provider.baseURL : '现有地址'}）：`)
  const nextModel = await ask(`模型名称（留空保留 ${selected.model || '当前模型'}）：`)
  const nextKey = await ask('模型 API Key（留空保留，输入不显示）：', true)
  if (nextUrl) {
    const url = new URL(nextUrl)
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('模型地址必须是 HTTP(S)')
    provider.baseURL = nextUrl
  }
  if (nextModel) {
    const previousModel = provider.models?.find((model: any) => model.id === selected.model)
    selected.model = nextModel
    if (!provider.models?.some((model: any) => model.id === nextModel)) provider.models = [...(provider.models || []), { ...(previousModel || {}), id: nextModel, name: nextModel }]
  }
  if (nextKey) {
    const key = provider.apiKeyEnv || 'STANDALONE_LLM_API_KEY'
    provider.apiKeyEnv = key
    environment[key] = nextKey
  }
  if (defaultRow) defaultRow.config = selected
}

async function editInteractiveMcp(current: StandaloneConfig['mcp'], ask: ConfigurePrompt) {
  const mcp = structuredClone(current)
  for (const server of mcp.servers) {
    const field = server.specUrl ? 'specUrl' : server.url ? 'url' : undefined
    if (!field) continue
    const label = server.description || server.serverName || server.id
    const address = await ask(server.specUrl ? `MCP ${label} 是旧 OpenAPI 连接，请先在平台接入并填写发布后的 MCP URL：` : `MCP ${label} 地址（留空保留 ${server[field]}）：`)
    const key = await ask(`MCP ${label} 凭据（留空保留，输入不显示）：`, true)
    updateMcpConnection(server, { ...(address ? { url: address } : {}), ...(key ? { token: key } : {}) })
  }
  return mcp
}

export async function configureInteractive({ root = runtimeRoot(), home = process.env.DSH_HOME || '/var/lib/dsh' } = {}) {
  if (!process.stdin.isTTY) throw new Error('交互配置需要终端；自动化可使用 ./dsh-dev configure --config-file <JSON>')
  const current = readStandaloneConfig(home)
  const nativePatch = load(readFileSync(modelPatchPath(root, home, readStandaloneConfig(home).profile), 'utf8'), { schema: patchSchema }) as any[]
  const environment = readEnvironment(join(home, 'standalone/environment.llm-api-key'))
  let muted = false
  const output = new Writable({ write(chunk, _encoding, callback) { if (!muted) process.stdout.write(chunk); callback() } })
  const reader = createInterface({ input: process.stdin, output, terminal: true })
  const ask = async (prompt: string, secret = false) => {
    if (secret) { process.stdout.write(prompt); muted = true }
    try { return (await reader.question(secret ? '' : prompt)).trim() }
    finally { if (secret) { muted = false; process.stdout.write('\n') } }
  }
  try {
    await editInteractiveModel(current, nativePatch, environment, ask)
    const mcp = await editInteractiveMcp(current.mcp, ask)
    return await configureStandalone({ modelPatch: nativePatch, mcp, environment }, { home, root })
  } finally { reader.close(); output.end() }
}

export function prepareStandaloneSdk({ root = runtimeRoot(), home = process.env.DSH_HOME || '/var/lib/dsh' } = {}) {
  const config = readStandaloneConfig(home)
  if (config.profile !== 'sdk') throw new Error('当前运行包不是 SDK 型智能体')
  const harness = parseHarnessRuntime(readFileSync(join(nativeRoot(root), 'harness.yaml'), 'utf8'))
  const modelPatch = load(readFileSync(modelPatchPath(root, home, readStandaloneConfig(home).profile), 'utf8'), { schema: patchSchema }) as any[]
  const selected = harness?.model_bindings?.main ?? modelPatch.find(row => row?.id === 'agent-default-model')?.config
  if (!selected || typeof selected.provider !== 'string' || typeof selected.model !== 'string') throw new Error('尚未配置 SDK 调用模型，请运行 ./dsh-dev configure --config-file <JSON>')
  const options = { profile: 'sdk', dshHome: home, dshBin: '/opt/dsh/apps/cli/lib/bin.js',
    cwd: process.env.DSH_WORKSPACE_PATH ?? (harness?.project_workspace ? '/work/project' : '/work/harness/workspace'),
    patches: [...(modelPatchPath(root, home, config.profile) === join(home, 'standalone/model.patch.yml')
      ? [modelPatchPath(root, home, config.profile)] : []), join(home, 'standalone/runtime.patch.yml')], provider: selected.provider, model: selected.model,
    reasoningEffort: selected.reasoningEffort || 'off' }
  write(join(home, 'standalone/sdk-options.json'), JSON.stringify(options, null, 2) + '\n')
  return options
}

async function runStandaloneSdkExample(options: { root?: string; home?: string; input?: string } = {}) {
  const root = options.root ?? runtimeRoot(), home = options.home ?? process.env.DSH_HOME ?? '/var/lib/dsh'
  const request = JSON.parse(options.input ?? readFileSync(join(home, 'standalone/input.json'), 'utf8')) as { input?: unknown } | null
  if (typeof request?.input !== 'string' || Object.keys(request).length !== 1) throw new Error('SDK 示例仅接受输入文本')
  prepareStandaloneSdk({ root, home })
  const environment = readEnvironment(join(home, 'standalone/environment.llm-api-key'))
  const args = [join(home, 'standalone/sdk-app/example.ts'), request.input]
  const child = spawn(process.execPath, args, { env: { ...process.env, ...environment, HOME: home, DSH_HOME: home, HARNESS_SDK_OPTIONS: join(home, 'standalone/sdk-options.json'), ...(readStandaloneConfig(home).offlineKnowledge ? { DSH_WEB_FETCH_PROVIDER: 'harness-offline-knowledge' } : {}) }, stdio: ['inherit', 'pipe', 'pipe'] })
  const secrets = Object.entries(environment).filter(([key, value]) => /key|token|password|secret|cookie/i.test(key) && value).map(([, value]) => value)
  const forward = async (input: NodeJS.ReadableStream, output: NodeJS.WritableStream) => {
    const reader = createInterface({ input })
    for await (const line of reader) {
      let safe = redactText(line)
      for (const secret of secrets) safe = safe.replaceAll(secret, '[REDACTED]')
      try { safe = JSON.stringify(JSON.parse(safe)) } catch {   }
      output.write(safe + '\n')
    }
  }
  const forwarded = [forward(child.stdout!, process.stdout), forward(child.stderr!, process.stderr)]
  const stop = (signal: NodeJS.Signals) => child.kill(signal)
  const int = () => stop('SIGINT'), term = () => stop('SIGTERM')
  process.on('SIGINT', int); process.on('SIGTERM', term)
  try {
    const code = await new Promise<number>((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)) })
    await Promise.all(forwarded)
    return code
  }
  finally { process.removeListener('SIGINT', int); process.removeListener('SIGTERM', term) }
}
async function main() {
  try {
    switch (process.argv[2]) {
      case 'init':
        console.log(JSON.stringify(initializeStandalone()))
        break
      case 'configure':
        console.log(JSON.stringify(process.argv[3] ? await configureStandalone(process.argv[3]) : await configureInteractive()))
        break
      case 'configure-mcp': {
        const fields = readFileSync(0, 'utf8').split('\0')
        if (![3, 4].includes(fields.length) || fields.at(-1) !== '') throw new Error('MCP 参数格式无效')
        console.log(JSON.stringify(await configureMcpConnection({ id: fields[0], ...(fields[1] ? { url: fields[1] } : {}),
          ...(fields.length === 4 ? { token: fields[2] } : {}) })))
        break
      }
      case 'sdk-prepare':
        prepareStandaloneSdk()
        console.log(JSON.stringify({ prepared: true }))
        break
      case 'sdk-example-json':
        process.exitCode = await runStandaloneSdkExample({ input: readFileSync(0, 'utf8') })
        break
      case 'sdk-example-file':
        process.exitCode = await runStandaloneSdkExample()
        break
      default:
        throw new Error('未知独立运行命令')
    }
  } catch (error) { console.error(error instanceof Error ? error.message : '独立智能体启动失败'); process.exitCode = 1 }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main()
