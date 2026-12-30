import ts from 'typescript'
import { parse } from 'yaml'
import type { Context, Finding } from './types.mts'

function checkManagerStartEntrypoints(read: Context['read']): Finding[] {
  const findings: Finding[] = []
  const deploy = 'packages/tooling/hep-deploy'
  const launch = `${deploy}/manager-launch.mts`
  for (const [entry, retired, consumer] of [
    ['manager-start.mts', 'platform/env/manager-start.mts', `${deploy}/platform-lifecycle.mts`],
    ['manager-initialize.mts', 'platform/bootstrap/start.mts', launch],
  ]) {
    const current = 'apps/cli/' + entry
    if (read(retired)) findings.push({ path: retired, message: `管理启动入口已迁移至 ${current}` })
    if (!read(current)) findings.push({ path: current, message: '缺少管理启动的 TypeScript 入口' })
    const source = read(consumer)?.toString('utf8') ?? ''
    if (!source.includes(current) || source.includes(retired)) {
      findings.push({ path: consumer, message: `管理启动必须调用 ${current}` })
    }
  }
  const contracts = { './bootstrap-preflight': './bootstrap-preflight.mts', './bootstrap-server': './bootstrap/server.mts' }
  const migrated = [['inspection.mts', 'bootstrap-preflight.mts'], ['server.ts', 'bootstrap/server.mts'],
    ['client.ts', 'bootstrap/client.ts'], ['workspace.ts', 'bootstrap/workspace.ts']]
  for (const [old, current] of migrated) {
    const former = `platform/bootstrap/${old}`, destination = `${deploy}/${current}`
    if (read(former)) findings.push({ path: former, message: `管理初始化已迁移至 ${destination}` })
    if (!read(destination)) findings.push({ path: destination, message: '缺少管理初始化的 TypeScript 入口或依赖' })
  }
  const manifest = `${deploy}/package.json`
  try {
    const { exports } = JSON.parse(read(manifest)?.toString() ?? '{}')
    if (Object.entries(contracts).some(([entry, target]) => exports?.[entry] !== target)) throw new Error()
  } catch {
    findings.push({ path: manifest, message: '部署工具须声明 ./bootstrap-preflight 与 ./bootstrap-server 初始化出口' })
  }
  for (const [path, targets] of [
    ['apps/cli/manager-initialize.mts', [`../../${deploy}/bootstrap-preflight.mts`, `../../${deploy}/bootstrap/server.mts`]],
    [launch, ['./bootstrap-preflight.mts']],
  ] as const) {
    const source = read(path)?.toString('utf8') ?? ''
    if (targets.some(target => !source.includes(`'${target}'`)) || source.includes('platform/bootstrap/')) {
      findings.push({ path, message: '管理首次启动须使用部署工具的初始化入口' })
    }
  }
  return findings
}

function functionCalls(source: ts.SourceFile, name: string) {
  const target = source.statements.find(statement =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === name)
  const calls = new Set<string>()
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.add(node.expression.text)
    ts.forEachChild(node, visit)
  }
  if (target) visit(target)
  return calls
}

function checkNativeManagerHandoff(read: Context['read']): Finding[] {
  const findings: Finding[] = []
  const deploy = 'packages/tooling/hep-deploy'
  const launch = `${deploy}/manager-launch.mts`
  const handoff = `${deploy}/manager-workspace-mount.mts`
  const launchText = read(launch)?.toString('utf8') ?? ''
  for (const retired of ['platform/env/manager-process.mts', 'apps/cli/manager-process.mts']) {
    if (read(retired)) findings.push({ path: retired, message: '管理助手由部署工具直接交接原生进程' })
    if (launchText.includes(retired)) findings.push({ path: launch, message: '管理启动引用了已退役的二次启动入口' })
  }
  const source = ts.createSourceFile(launch, launchText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const importsHandoff = source.statements.some(statement => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || statement.moduleSpecifier.text !== './manager-workspace-mount.mts') return false
    const bindings = statement.importClause?.namedBindings
    return bindings && ts.isNamedImports(bindings)
      && bindings.elements.some(binding => binding.name.text === 'launchManager' && !binding.propertyName)
  })
  if (!importsHandoff || !functionCalls(source, 'launchRuntime').has('launchManager')) {
    findings.push({ path: launch, message: '管理入口须通过部署工具直接启动原生 DSH' })
  }
  const handoffSource = ts.createSourceFile(handoff, read(handoff)?.toString('utf8') ?? '', ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const calls = functionCalls(handoffSource, 'launchManager')
  if (['checkManagerSkillProfile', 'managerWorkspaceMount', 'verifyManagerControlGit', 'execRuntimeCommand'].some(name => !calls.has(name))) {
    findings.push({ path: handoff, message: '原生启动须校验 Skill、管理工作区和 Git 归属后再交接进程' })
  }
  return findings
}

function checkBusinessReadinessEntrypoint(read: Context['read']): Finding[] {
  const owner = 'packages/tooling/hep-deploy'
  const entry = 'business-readiness.mts'
  const current = `${owner}/${entry}`
  const retired = `platform/${entry}`
  const findings: Finding[] = []
  if (read(retired)) findings.push({ path: retired, message: `业务就绪诊断已迁至 ${current}` })
  if (!read(current)) findings.push({ path: current, message: '缺少托管业务实例就绪诊断入口' })
  const manifest = `${owner}/package.json`
  try {
    if (JSON.parse(read(manifest)!.toString()).exports?.['./business-readiness'] !== `./${entry}`) throw new Error()
  } catch { findings.push({ path: manifest, message: '部署工具须声明 ./business-readiness 就绪诊断出口' }) }
  const callers = [
    [`${owner}/platform-lifecycle.mts`, `./${entry}`, `../../../${retired}`],
    [`${owner}/verify.mts`, `./${entry}`, `../../../${retired}`],
  ]
  for (const [path, target, former] of callers) {
    const source = read(path)?.toString('utf8') ?? ''
    if (!source.includes(`'${target}'`) || source.includes(`'${former}'`)) {
      findings.push({ path, message: `平台启动和在线核验须复用 ${current}` })
    }
  }
  return findings
}

function checkProfileToolLayout(read: Context['read']): Finding[] {
  const owner = 'packages/tooling/hep-deploy'
  const directory = `${owner}/profile`
  const findings: Finding[] = []
  for (const name of ['prepare.mts', 'applied-platform-prepare.mts', 'codex-retirement.mts', 'manager-context.mts',
    'native-store.mts', 'native-store-system.mts', 'program-links.mts', 'rendered-profile.mts', 'runtime-dsh.mts']) {
    const current = `${directory}/${name}`
    const retired = name === 'applied-platform-prepare.mts' ? `platform/${name}` : `packages/tooling/hep-deploy/platform-support/profile/${name}`
    if (read(retired)) findings.push({ path: retired, message: `部署 Profile 实现已归 ${current}` })
    if (!read(current)) findings.push({ path: current, message: '缺少部署 Profile 实现' })
  }
  const manifest = `${owner}/package.json`
  try {
    const { exports } = JSON.parse(read(manifest)?.toString() ?? '{}')
    if (exports?.['./profile-prepare'] !== './profile/prepare.mts'
      || exports?.['./applied-platform-prepare'] !== './profile/applied-platform-prepare.mts') throw new Error()
  } catch {
    findings.push({ path: manifest, message: '部署工具须声明 Profile 准备和已应用配置写入出口' })
  }
  for (const [path, targets] of [
    [`${owner}/platform-lifecycle.mts`, [`${directory}/prepare.mts`]],
    [`${directory}/prepare.mts`, ['./applied-platform-prepare.mts', `${directory}/native-store.mts`]],
    [`${owner}/manager-launch.mts`, ['./profile/codex-retirement.mts', './profile/program-links.mts', './profile/manager-context.mts', './profile/runtime-dsh.mts']],
    [`${owner}/update.mts`, ['./profile/prepare.mts', directory]],
    [`${owner}/update-profile.mts`, ['./profile/prepare.mts', './profile/program-links.mts']],
  ] as const) {
    const source = read(path)?.toString('utf8') ?? ''
    if (targets.some(target => !source.includes(`'${target}'`)) || source.includes('packages/tooling/hep-deploy/platform-support/profile/prepare.mts')) {
      findings.push({ path, message: '平台准备、管理启动与更新须复用部署 Profile 实现' })
    }
  }
  return findings
}

function checkNativeProfilePreparation(read: Context['read']): Finding[] {
  const owner = 'packages/tooling/hep-deploy'
  const entry = 'native-profile-references.mts'
  const current = `${owner}/${entry}`
  const retired = `platform/${entry}`
  const findings: Finding[] = []
  if (read(retired)) findings.push({ path: retired, message: `原生 Profile 引用迁移已归 ${current}` })
  if (!read(current)) findings.push({ path: current, message: '缺少原生 Profile 引用迁移入口' })
  const manifest = `${owner}/package.json`
  try {
    const { exports } = JSON.parse(read(manifest)?.toString() ?? '{}')
    if (exports?.['./native-profile-references'] !== `./${entry}`) throw new Error()
  } catch {
    findings.push({ path: manifest, message: '部署工具须声明 ./native-profile-references 出口' })
  }
  for (const [path, target, former] of [
    [`${owner}/profile/prepare.mts`, `../${entry}`, `../../../../${retired}`],
    [`${owner}/manager-launch.mts`, `./${entry}`, `../../../${retired}`],
    [`${owner}/update.mts`, current, retired],
  ]) {
    const source = read(path)?.toString('utf8') ?? ''
    if (!source.includes(`'${target}'`) || source.includes(`'${former}'`)) {
      findings.push({ path, message: `Profile 准备、管理启动和更新摘要须使用 ${current}` })
    }
  }
  return findings
}

function checkSourceRoutes(read: Context['read'], routes: readonly (readonly [string, readonly string[]])[],
  retired: readonly string[], message: string): Finding[] {
  return routes.flatMap(([path, targets]) => {
    const source = read(path)?.toString() ?? ''
    return targets.some(target => !source.includes(target)) || retired.some(target => source.includes(target))
      ? [{ path, message }] : []
  })
}

function checkNativePackageLinkTool(read: Context['read']): Finding[] {
  const deploy = 'packages/tooling/hep-deploy'
  const entry = 'profile/native-package-links.mts'
  const current = `${deploy}/${entry}`
  const retired = 'packages/tooling/hep-deploy/platform-support/plugin/native-packages.mts'
  const manifest = `${deploy}/package.json`
  const findings: Finding[] = []
  if (read(retired)) findings.push({ path: retired, message: `插件依赖建链已归 ${current}` })
  if (!read(current)) findings.push({ path: current, message: '缺少部署工具的插件依赖建链入口' })
  try {
    const { exports } = JSON.parse(read(manifest)?.toString() ?? '{}')
    if (exports?.['./native-package-links'] !== `./${entry}`) throw new Error()
  } catch {
    findings.push({ path: manifest, message: '部署工具须声明 ./native-package-links 建链出口' })
  }
  return [...findings, ...checkSourceRoutes(read, [
    [`${deploy}/profile/program-links.mts`, ["from './native-package-links.mts'"]],
    [`${deploy}/update-profile.mts`, [`from './${entry}'`]],
    [`${deploy}/build/platform-bundles.mts`, ["from '../profile/native-package-links.mts'"]],
    ['scripts/test/run', [`$ROOT/${current}`]],
    ['packages/host/hep-mcp/contracts/implementation-files.ts', [`'${current}'`]],
  ], ['native-packages.mts'], `插件依赖建链须使用 ${current}`)]
}

function checkBuildToolEntrypoints(read: Context['read']): Finding[] {
  const owner = 'packages/tooling/hep-deploy'
  const directory = `${owner}/build`
  const runtimeLayout = 'packages/runtime/hep-business-runtime/adapter/runtime-package-layout.mts'
  const names = ['build-env', 'build-npm', 'business-boundary', 'business-packages', 'platform-bundles', 'pnpm-lock', 'runtime-bundles', 'source-build']
  const retired = ['platform/build-env.mts', 'platform/source-build.mts', 'packages/tooling/hep-deploy/platform-support/plugin/build.mjs',
    'packages/tooling/hep-deploy/platform-support/plugin/build-runtime.mts', 'packages/tooling/hep-deploy/platform-support/plugin/business-boundary.mts', 'packages/business-package-build.mjs']
  const findings = retired.filter(path => read(path)).map(path => ({ path, message: '构建工具已归部署包，禁止恢复旧路径' }))
  if (!read(runtimeLayout)) findings.push({ path: runtimeLayout, message: '缺少构建与固定 Runtime 共用的 v1 制品布局' })
  for (const name of [...names, 'platform-build-entry']) {
    const path = `${directory}/${name}.mts`
    if (!read(path)) findings.push({ path, message: '缺少部署构建工具实现' })
  }
  const manifest = `${owner}/package.json`
  try {
    const { exports } = JSON.parse(read(manifest)?.toString() ?? '{}')
    if (names.some(name => exports?.[`./${name}`] !== `./build/${name}.mts`)) throw new Error()
  } catch {
    findings.push({ path: manifest, message: '部署包须声明构建、角色依赖边界与锁比对的出口' })
  }
  const routes = [
    ['packages/tooling/hep-deploy/platform-support/tool-env.sh', [`${directory}/build-env.mts`]],
    [`${owner}/platform-lifecycle.mts`, ['./build/build-env.mts', './build/source-build.mts']],
    [`${owner}/profile/prepare.mts`, [`${directory}/source-build.mts`]],
    ['scripts/check/dependency-rules.mts', [`${directory}/pnpm-lock.mts`, `${directory}/runtime-bundles.mts`]],
    ['scripts/check/distribute.mts', [`${directory}/pnpm-lock.mts`]],
    [`${directory}/platform-bundles.mts`, ["from './runtime-bundles.mts'", "from './business-boundary.mts'"]],
    ['packages/tooling/hep-deploy/platform-support/plugin/package.json', ['node ../../build/platform-bundles.mts']],
    ['scripts/test/run', [`$ROOT/${directory}/platform-bundles.mts`]],
    [`${directory}/build-env.mts`, ["from './platform-build-entry.mts'", 'platformBuildEntry(root)']],
    [`${owner}/compiled-artifacts.mts`, ["from './build/platform-build-entry.mts'", 'platformBuildEntry(programRoot)']],
    ['packages/runtime/hep-business-runtime/adapter/build-image.sh', ['--stage-context', 'image-identity.mts']],
    [`${directory}/runtime-bundles.mts`, ["from './business-packages.mts'"]],
    [`${directory}/business-packages.mts`, ['platformPluginTypeSources(programRoot)', "from '../../../runtime/hep-business-runtime/adapter/runtime-package-layout.mts'"]],
    ['packages/runtime/hep-business-runtime/adapter/runtime-bundle.mts', ["from './runtime-package-layout.mts'"]],
    [`${owner}/agent/runtime/compact.mts`, [`${directory}/runtime-bundles.mts`, "from '../../build/business-packages.mts'"]],
    [`${owner}/dsh/typecheck.mts`, ["from '../build/business-packages.mts'"]],
    [`${owner}/agent/dependencies.mts`, ["from '../build/business-boundary.mts'"]],
    [`${owner}/update.mts`, ['platformBuildEntry(options.programRoot)', `'${directory}/runtime-bundles.mts'`, `'${directory}/business-boundary.mts'`,
      `'${directory}/business-packages.mts'`, `'${runtimeLayout}'`]],
    ['packages/host/hep-mcp/contracts/implementation-files.ts',
      [`'${directory}/platform-bundles.mts'`, `'${directory}/runtime-bundles.mts'`, `'${directory}/business-boundary.mts'`,
        `'${directory}/business-packages.mts'`, `'${runtimeLayout}'`]],
  ] as const
  return [...findings, ...checkSourceRoutes(read, routes, [...retired, "'./build-runtime.mts'"],
    '构建、Runtime 依赖检查和实现摘要须使用部署工具入口')]
}

function checkNativeManagerArtifacts(read: Context['read']): Finding[] {
  const owner = 'packages/host/hep-mcp'
  const contract = 'contracts/native-manager-artifact.ts'
  const template = `${owner}/resources/native-manager/manifest.json`
  const descriptor = `${owner}/package.json`
  const former = 'packages/tooling/hep-deploy/platform-support/plugin/native-mcp/package.json'
  const obsolete = 'packages/tooling/hep-deploy/platform-support/plugin/business/mcp-manager.ts'
  const findings: Finding[] = []
  if (read(former)) findings.push({ path: former, message: `原生 MCP 制品清单已归 ${template}` })
  try {
    const { exports } = JSON.parse(read(descriptor)?.toString() ?? '{}')
    if (exports?.['./native-manager-artifact'] !== `./${contract}`) throw new Error()
  } catch { findings.push({ path: descriptor, message: 'H03 须声明原生 MCP 制品合同的公开出口' }) }
  try {
    const { main, exports, dsh } = JSON.parse(read(template)?.toString() ?? '{}')
    if (main !== './index.mjs' || exports?.['.'] !== main || exports?.['./client'] !== './client.js' || dsh?.client?.platform !== 'web') throw new Error()
  } catch { findings.push({ path: template, message: 'H03 须提供原生 MCP 的宿主和浏览器装载清单' }) }
  const deploy = 'packages/tooling/hep-deploy'
  return [...findings, ...checkSourceRoutes(read, [
    [`${owner}/${contract}`, [`'${template}'`]],
    [`${owner}/contracts/implementation-files.ts`, ['nativeMcpManifestSource']],
    [`${deploy}/build/runtime-bundles.mts`, ['nativeMcpHostSource', 'nativeMcpArtifactDirectory']],
    [`${deploy}/build/platform-bundles.mts`, ['nativeMcpClientSource', 'nativeMcpManifestSource', 'businessMcpManagerModule']],
    [`${deploy}/update.mts`, ['nativeMcpManifestSource', './update-build-artifacts.mts', 'collectManagementArtifacts']],
    [`${deploy}/update-build-artifacts.mts`, ['native-manager-artifact.ts', 'businessMcpManagerModule']],
    [`${deploy}/compiled-artifacts.mts`, ['nativeMcpArtifactFiles']],
    ['packages/runtime/hep-business-runtime/adapter/managed-launch-assembly.mts', ['nativeMcpArtifactDirectory', 'nativeMcpArtifactFiles']],
    ['packages/runtime/hep-business-runtime/adapter/instance-assets.ts', ['nativeMcpArtifactDirectory']],
  ], [former, obsolete, "'business/mcp-manager.ts'"], '原生 MCP 构建、制品核验和更新须使用 H03 的制品合同')]
}

function checkWorkspaceExtensionLayout(read: Context['read']): Finding[] {
  const owner = 'packages/tooling/hep-deploy'
  const entry = `${owner}/extensions/entries.mts`
  const retired = ['entries.mts', 'entries.json', 'business-module.mts', 'fixed-source.mts']
    .map(name => `platform/extensions/${name}`)
  const findings = retired.filter(path => read(path)).map(path => ({ path, message: '现行工作区扩展入口已迁移，旧文件只供历史程序根回读' }))
  if (!read(entry)) findings.push({ path: entry, message: '缺少部署工作区扩展定位入口' })
  const manifest = `${owner}/package.json`
  try {
    const { exports } = JSON.parse(read(manifest)?.toString() ?? '{}')
    if (exports?.['./workspace-extensions'] !== './extensions/entries.mts') throw new Error()
  } catch {
    findings.push({ path: manifest, message: '部署包须声明工作区扩展定位出口' })
  }
  const callers = ['compiled-artifacts.mts', 'component-artifacts.mts', 'manager-launch.mts', 'update-profile.mts', 'update.mts',
    'bootstrap/workspace.ts', 'build/source-build.mts', 'profile/prepare.mts']
  for (const caller of callers) {
    const path = `${owner}/${caller}`
    const source = read(path)?.toString() ?? ''
    const route = caller.includes('/') ? '../extensions/entries.mts' : './extensions/entries.mts'
    if (!source.includes(`'${route}'`) || source.includes(retired[0])) {
      findings.push({ path, message: '部署、准备和工作区初始化须共用扩展定位入口' })
    }
  }
  const update = `${owner}/update.mts`
  if (!read(update)?.toString().includes(`'${owner}/extensions'`)) {
    findings.push({ path: update, message: '源码更新摘要须纳入部署扩展定位实现' })
  }
  return findings
}

function checkAgentAccessConnector(read: Context['read']): Finding[] {
  const app = 'apps/cli/agent-access-connector.mts'
  const owner = 'packages/host/hep-instances'
  const contract = `${owner}/contracts/resource-connector.ts`
  const retired = 'packages/tooling/hep-deploy/platform-support/plugin/src/agent-access/connector.ts'
  const findings: Finding[] = []
  if (read(retired)) findings.push({ path: retired, message: '实例连接器与启动入口已移出旧聚合目录' })
  if (!read(contract)) findings.push({ path: contract, message: '缺少 H07 实例连接器' })
  for (const [path, key, target] of [
    ['apps/cli/package.json', './agent-access-connector', './agent-access-connector.mts'],
    [`${owner}/package.json`, './resource-connector', './contracts/resource-connector.ts'],
  ]) {
    try {
      const { exports } = JSON.parse(read(path)?.toString() ?? '{}')
      if (exports?.[key] !== target) throw new Error()
    } catch { findings.push({ path, message: `须声明实例连接器出口 ${key}` }) }
  }
  const routes = [
    [app, [`'../../${contract}'`]],
    ['packages/tooling/hep-deploy/build/platform-bundles.mts', [`join(programRoot, '${app}')`, "outputPath('lib/agent-access-connector.js')"]],
    ['examples/cross-framework/opencode-setup.mts', [`'../../${app}'`]],
    ['packages/host/hep-mcp/contracts/implementation-files.ts', [`'${app}'`, `'${contract}'`]],
    ['packages/tooling/hep-deploy/update.mts', [`'${app}'`]],
  ] as const
  return [...findings, ...checkSourceRoutes(read, routes, [retired], '实例连接器入口、制品输出或摘要引用未接到当前源码')]
}

function checkOfflineKnowledgeEntrypoint(read: Context['read']): Finding[] {
  const owner = 'packages/host/hep-delivery'
  const manifest = `${owner}/package.json`
  const entry = `${owner}/src/offline-knowledge.ts`
  const findings: Finding[] = []
  if (!read(entry)) findings.push({ path: entry, message: '缺少 H08 离线知识提供方' })
  try {
    const { exports } = JSON.parse(read(manifest)?.toString() ?? '{}')
    if (exports?.['./offline-knowledge'] !== './lib/offline-knowledge.js') throw new Error()
  } catch { findings.push({ path: manifest, message: 'H08 须声明离线知识制品的公开出口' }) }
  const profile = [['packages/tooling/hep-deploy/profile/rendered-profile.mts', ['@harness-engineering-platform/hep-delivery/offline-knowledge']]] as const
  const routes = [
    ['packages/tooling/hep-deploy/build/runtime-bundles.mts', ["entry.key === './offline-knowledge'", 'nativeNodeBuildOptions(program, knowledge.source, target)']],
    ['packages/runtime/hep-business-runtime/adapter/stage-standalone.mts', ['knowledgeArtifact(program)']],
  ] as const
  return [...findings, ...checkSourceRoutes(read, profile, ['harness-platform/offline-knowledge'], '管理 Profile 须使用 H08 的离线知识出口'),
    ...checkSourceRoutes(read, routes, ['src/standalone-knowledge/'],
    '离线知识的管理装配和独立包须使用同一 H08 制品')]
}

function checkPlatformLifecycleEntrypoint(read: Context['read'], launcher: string): Finding[] {
  const owner = 'packages/tooling/hep-deploy'
  const lifecycle = `${owner}/platform-lifecycle.mts`
  const entry = 'apps/cli/platform.mts'
  const retired = 'platform/lifecycle.mts'
  const findings: Finding[] = []
  if (read(retired)) findings.push({ path: retired, message: `平台生命周期已归 ${lifecycle}` })
  if (!read(lifecycle)) findings.push({ path: lifecycle, message: '缺少平台生命周期实现' })
  for (const [oldTest, currentTest] of [
    ['platform/test_lifecycle.mjs', 'tests/platform/lifecycle.test.mjs'],
    ['packages/tooling/hep-deploy/platform-support/test/resilience-program.mts', 'tests/support/resilience-program.mts'],
  ]) {
    if (read(oldTest)) findings.push({ path: oldTest, message: `生命周期测试文件已归 ${currentTest}` })
    if (!read(currentTest)) findings.push({ path: currentTest, message: '缺少生命周期测试或共享程序根夹具' })
  }
  const manifest = `${owner}/package.json`
  try {
    const { exports } = JSON.parse(read(manifest)?.toString() ?? '{}')
    if (exports?.['./platform-lifecycle'] !== './platform-lifecycle.mts') throw new Error()
  } catch {
    findings.push({ path: manifest, message: '部署工具须声明 ./platform-lifecycle 出口' })
  }
  const shell = 'packages/tooling/hep-deploy/platform-support/dsh-platform'
  const routes = [
    [entry, read(entry)?.toString() ?? '', `'../../${lifecycle}'`],
    [shell, read(shell)?.toString() ?? '', `exec "$HEP_NODE" "$HEP_ROOT/${entry}" "$@"`],
    ['apps/cli/hep.mts', launcher, "join(CLI_ROOT, 'platform.mts')"],
    [`${owner}/update-activity.mts`, read(`${owner}/update-activity.mts`)?.toString() ?? '', 'platformLifecycleEntry(target.prefix)'],
    [`${owner}/update.mts`, read(`${owner}/update.mts`)?.toString() ?? '', `'${lifecycle}'`],
  ]
  for (const [path, source, expected] of routes) {
    if (!source.includes(expected) || source.includes(retired) || source.includes("join(PLATFORM_ROOT, 'lifecycle.mts')")) {
      findings.push({ path, message: `平台命令与部署工具须使用 ${lifecycle} 的现行入口` })
    }
  }
  return findings
}

function checkCliWorkspaceDeclaration(read: Context['read']): Finding[] {
  const findings: Finding[] = []
  const instanceIo = 'apps/cli/instance-io.mts', oldInstanceIo = 'packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts'
  const evaluationIo = 'apps/cli/evaluation-io.mts', oldEvaluationIo = 'packages/tooling/hep-deploy/platform-support/store/evaluation-io-cli.mts'
  const paths = 'apps/cli/paths.mts', oldPaths = 'platform/paths-cli.mts'
  const contract = 'packages/host/hep-context/contracts/program-io.ts'
  if (!read(contract)) findings.push({ path: contract, message: '缺少当前程序根的登记与评测入口合同' })
  findings.push(...checkSourceRoutes(read, [
    ['packages/runtime/hep-business-runtime/adapter/evaluation-workspace.mts', ['hep-context/contracts/program-io.ts', "programIoEntry(this.program, 'instance-io')"]],
    ['packages/tooling/hep-deploy/bundle-layout.mts', ['hep-context/contracts/program-io.ts', "programIoEntry(program, 'instance-io')"]],
  ], [], '托管 Runtime 和安装布局须共用实例登记入口合同'))
  if (!read(instanceIo)) findings.push({ path: instanceIo, message: '缺少实例登记的 TypeScript 入口' })
  if (read(oldInstanceIo)) findings.push({ path: oldInstanceIo, message: '当前程序的实例登记入口已归应用 CLI，历史入口随原程序根保留' })
  if (!read(evaluationIo)) findings.push({ path: evaluationIo, message: '缺少评测存储的 TypeScript 子进程入口' })
  if (read(oldEvaluationIo)) findings.push({ path: oldEvaluationIo, message: '评测存储子进程已归产品 CLI，禁止恢复旧入口' })
  if (!read(paths)) findings.push({ path: paths, message: '缺少工作区路径的 TypeScript 入口' })
  if (read(oldPaths)) {
    findings.push({ path: oldPaths, message: '当前程序的路径入口已归应用 CLI，历史入口随原程序根保留' })
  }
  const buildImage = 'packages/runtime/hep-business-runtime/adapter/build-image.sh'
  const imageSource = read(buildImage)?.toString('utf8') ?? ''
  if (!imageSource.includes('/apps/cli/paths.mts') || imageSource.includes('/platform/paths-cli.mts')) {
    findings.push({ path: buildImage, message: '当前 Runtime 的路径解析须直接使用产品 CLI' })
  }
  const runtimeEnvironment = 'packages/tooling/hep-deploy/platform-support/runtime-env.sh'
  const environmentSource = read(runtimeEnvironment)?.toString('utf8') ?? ''
  if (!environmentSource.includes('apps/cli/paths.mts') || !environmentSource.includes('./paths')) {
    findings.push({ path: runtimeEnvironment, message: '冷启动须按所选程序根的 ./paths 声明读取路径入口' })
  }
  try {
    const pkg = JSON.parse(read('apps/cli/package.json')!.toString('utf8'))
    if (pkg.name !== '@harness-engineering-platform/cli' || pkg.private !== true || pkg.bin?.hep !== './hep') throw new Error()
    for (const name of ['dsh', 'instance-io', 'evaluation-io', 'paths', 'platform']) {
      if (pkg.exports?.['./' + name] !== './' + name + '.mts') {
        findings.push({ path: 'apps/cli/package.json', message: `产品 CLI 须声明工作区入口 ./${name}` })
      }
    }
    const scripts = read('apps/cli/hep')?.toString('utf8') ?? ''
    if (!scripts.includes('exec "$HEP_NODE" "$APP_ROOT/hep.mts" "$@"') || !read('apps/cli/hep.mts')) {
      findings.push({ path: 'apps/cli/hep', message: '产品 CLI 须执行本包的 TypeScript 入口' })
    }
  } catch { findings.push({ path: 'apps/cli/package.json', message: '产品 CLI 须有独立应用和唯一 hep 命令声明' }) }
  try {
    const workspace = parse(read('pnpm-workspace.yaml')!.toString('utf8'))
    if (!Array.isArray(workspace?.packages) || !workspace.packages.includes('apps/*')) throw new Error()
  } catch { findings.push({ path: 'pnpm-workspace.yaml', message: 'workspace 须登记 apps/* 产品入口' }) }
  return findings
}

function checkEngineeringScripts(read: Context['read'], launcher: string): Finding[] {
  const findings: Finding[] = []
  const checkRunner = 'scripts/check/runner.mts'
  if (!read(checkRunner) || !launcher.includes(`join(PROJECT_ROOT, '${checkRunner}')`)) {
    findings.push({ path: checkRunner, message: '产品工程检查须使用 scripts/check 的实现' })
  }
  const suite = 'scripts/test/suite-files.mts'
  if (read('platform/check/suite-files.mts') || !read(suite) || !read('scripts/test/run')?.toString('utf8').includes(suite)) {
    findings.push({ path: suite, message: '平台测试调度与发现须使用 scripts/test 的实现' })
  }
  return findings
}

function checkSharedTestSupport(read: Context['read'], allFiles: readonly string[]): Finding[] {
  const support = 'tests/support/'
  const retired = 'platform/testkit/'
  const retiredTest = 'packages/tooling/hep-deploy/platform-support/test/testkit.test.mjs'
  const findings = [...allFiles.filter(path => path.startsWith(retired)), retiredTest]
    .filter(path => read(path)).map(path => ({ path, message: '共享测试支持已迁至 tests/support，禁止恢复旧路径' }))
  const composition = support + 'composition-fixtures.mjs'
  const report = support + 'report-advice-loader.mjs'
  const required = [composition, report, ...['acceptance-evidence.mts', 'composition-runtime.mjs', 'mcp-catalog.mts',
    'mcp.mts', 'testkit.mts', 'testkit.test.mjs'].map(name => support + name)]
  for (const path of required) {
    if (!read(path)) findings.push({ path, message: '缺少当前共享测试支持文件' })
  }
  return [...findings, ...checkSourceRoutes(read, [
    ['scripts/test/run', [composition, report]],
    ['scripts/check/external-checks.mts', [composition]],
    ['.hep/checks.json', [support + 'testkit.test.mjs']],
  ], [retired, retiredTest], '测试套件和合同门禁须使用当前 tests/support 入口')]
}

function checkMaintenanceEntrypoints(read: Context['read']): Finding[] {
  const prepare = 'packages/tooling/hep-deploy/mcp-store-prepare.mts'
  const registry = 'apps/cli/mcp-registry.mts'
  const launcher = 'apps/cli/hep.mts'
  const source = read(launcher)?.toString('utf8') ?? ''
  const findings: Finding[] = []
  for (const path of [prepare, registry]) {
    if (!read(path)) findings.push({ path, message: '缺少维护入口' })
  }
  for (const { domain, file, routes } of [
    { domain: 'evaluation', file: 'evaluation-maintenance.mts', routes: 2 },
    { domain: 'business', file: 'business-reconcile.mts', routes: 1 },
  ]) {
    const path = `apps/cli/${file}`
    if (!read(path)) findings.push({ path, message: '缺少维护入口' })
    const oldApplication = `${domain}-import.mts`
    const oldStore = `store/${domain}-import-cli.mts`
    for (const retired of [`apps/cli/${oldApplication}`, `platform/${oldStore}`,
      `packages/tooling/hep-deploy/platform-support/${oldStore}`]) {
      if (read(retired)) findings.push({ path: retired, message: '数据导入入口已退役' })
    }
    if (source.includes(oldApplication) || source.includes(oldStore)
      || source.split(`join(CLI_ROOT, '${file}')`).length !== routes + 1) {
      findings.push({ path: launcher, message: `维护命令须调用当前入口 ${path}` })
    }
  }
  const callers = [
    ['packages/tooling/hep-deploy/profile/prepare.mts', prepare, "'platform/mcp-store-prepare.mts'"],
    [launcher, "join(CLI_ROOT, 'mcp-registry.mts')", 'store/mcp-credentials-cli.mts'],
  ]
  return [...findings, ...callers.flatMap(([path, target, retired]) => {
    const source = read(path)?.toString('utf8') ?? ''
    return source.includes(target) && !source.includes(retired) ? [] : [{ path, message: `维护命令须调用当前入口 ${target}` }]
  })]
}

function checkDshMaintenanceEntrypoints(read: Context['read'], launcher: string): Finding[] {
  const owner = 'packages/tooling/hep-deploy'
  const app = 'apps/cli/dsh.mts'
  const tools = ['api', 'boundary', 'typecheck', 'upgrade']
  const retired = ['api', 'boundary', 'source', 'upgrade'].map(name => `platform/dsh/${name}.mts`)
  retired.push('platform/dsh/README.md', 'platform/dsh/tsconfig.json', 'packages/tooling/hep-deploy/platform-support/plugin/typecheck.mts')
  const findings = retired.filter(path => read(path)).map(path => ({ path, message: 'DSH 维护已迁至应用入口与部署工具' }))
  const manifest = `${owner}/package.json`
  try {
    const { exports } = JSON.parse(read(manifest)?.toString() ?? '{}')
    if (tools.some(name => exports?.[`./dsh-${name}`] !== `./dsh/${name}.mts`)) throw new Error()
  } catch { findings.push({ path: manifest, message: '部署工具须声明 DSH 检查、类型校验与升级出口' }) }
  for (const name of [...tools, 'declarations']) {
    const path = `${owner}/dsh/${name}.mts`
    if (!read(path)) findings.push({ path, message: '缺少部署工具的 DSH 实现' })
  }
  if (!read(`${owner}/dsh/tsconfig.json`)) findings.push({ path: `${owner}/dsh/tsconfig.json`, message: '缺少 DSH 维护类型工程' })
  if (!launcher.includes("join(CLI_ROOT, 'dsh.mts')")) {
    findings.push({ path: 'apps/cli/hep.mts', message: 'hep dsh 须使用应用入口' })
  }
  const routes = [
    [app, [`../../${owner}/dsh/api.mts`, `../../${owner}/dsh/upgrade.mts`]],
    ['scripts/check/external-checks.mts', [`../../${owner}/dsh/boundary.mts`, `../../${owner}/dsh/api.mts`]],
    ['packages/tooling/hep-deploy/platform-support/plugin/package.json', ['node ../../dsh/typecheck.mts']],
    [`${owner}/dsh/api.mts`, ["'./typecheck.mts'", 'hep-context/contracts/source-lock.ts', 'tsconfig.platform.json']],
  ] as const
  return [...findings, ...checkSourceRoutes(read, routes, retired, 'DSH 维护调用须引用现行入口与来源锁')]
}

function checkTypeScriptProjects(read: Context['read']): Finding[] {
  const base = 'tsconfig.base.json', types = 'tsconfig.types.json', aggregate = 'tsconfig.platform.json'
  const yaml = 'scripts/check/types/js-yaml.d.ts', deploy = 'packages/tooling/hep-deploy/dsh'
  const retired = ['packages/tooling/hep-deploy/platform-support/plugin/tsconfig.json', 'packages/tooling/hep-deploy/platform-support/plugin/src/agents/yaml.d.ts']
  const findings = retired.filter(path => read(path)).map(path => ({ path, message: '旧平台类型工程或声明已退役' }))
  const shapes = [
    [base, (config: Record<string, unknown>) => Object.keys(config).length === 1
      && Boolean(config.compilerOptions) && typeof config.compilerOptions === 'object' && !Array.isArray(config.compilerOptions)],
    [types, (config: Record<string, unknown>) => Object.keys(config).length === 1
      && Array.isArray(config.files) && config.files.includes(yaml)],
    [aggregate, (config: Record<string, unknown>) => JSON.stringify(config.extends) === JSON.stringify(['./' + base, './' + types])
      && Array.isArray(config.include) && config.include.length > 0],
  ] as const
  for (const [path, valid] of shapes) {
    const { config, error } = ts.parseConfigFileTextToJson(path, read(path)?.toString() ?? '')
    if (error || !config || !valid(config)) {
      findings.push({ path, message: '类型工程须分别声明共享编译选项、类型文件和平台检查范围' })
    }
  }
  if (!read(yaml)) findings.push({ path: yaml, message: '缺少共享 js-yaml 类型声明' })
  return [...findings, ...checkSourceRoutes(read, [
    ['scripts/check/isolation-eslint.config.mts', ['./' + aggregate]],
    ['scripts/check/isolation-dependencies.cjs', ['../../' + aggregate]],
    [`${deploy}/typecheck.mts`, [aggregate]],
    [`${deploy}/tsconfig.json`, ['../../../../' + yaml]],
  ], retired, '隔离门禁和 DSH 类型检查须引用当前 TypeScript 工程与声明')]
}

function checkGcEntrypoints(read: Context['read'], launcher: string): Finding[] {
  const retired = ['gc.mts', 'gc-docker.mts', 'gc-audit.mts', 'gc-references.mts'].map(file => `packages/tooling/hep-deploy/platform-support/store/${file}`)
  const findings = retired.filter(path => read(path)).map(path => ({ path, message: '存储回收已归应用 CLI 和部署工具，禁止恢复旧入口' }))
  const cli = 'apps/cli/gc.mts'
  if (!read(cli) || launcher.split("join(CLI_ROOT, 'gc.mts')").length !== 3) {
    findings.push({ path: cli, message: 'hep gc 与 hep doctor 须共用应用的存储入口' })
  }
  return findings
}

function checkHostPostgresEntrypoints(read: Context['read']): Finding[] {
  const retired = ['core.mts', 'backup.mts', 'core.compose.yaml', 'installation-provider.mts', 'restore-authorities.mts']
    .map(file => `packages/tooling/hep-deploy/platform-support/store/${file}`)
  const findings = retired.filter(path => read(path)).map(path => ({ path, message: '宿主 PostgreSQL 实现已迁至 hep-deploy，禁止恢复旧路径' }))
  const owner = 'packages/tooling/hep-deploy'
  const contracts = ['postgres-core', 'postgres-archive', 'postgres-installation-provider', 'postgres-projections']
  for (const file of [...contracts.map(name => name + '.mts'), 'postgres.compose.yaml', 'postgres-projection-entry.mts']) {
    const path = `${owner}/${file}`
    if (!read(path)) findings.push({ path, message: '缺少宿主 PostgreSQL 实现或其 Compose 模板' })
  }
  const manifest = `${owner}/package.json`
  try {
    const { exports } = JSON.parse(read(manifest)?.toString('utf8') ?? '{}')
    if (contracts.some(name => exports?.['./' + name] !== './' + name + '.mts')) throw new Error()
  } catch {
    findings.push({ path: manifest, message: `宿主 PostgreSQL 须声明公开出口 ${contracts.join('、')}` })
  }
  return findings
}

function checkCoreCliEntrypoints(read: Context['read'], launcher: string): Finding[] {
  const findings: Finding[] = []
  const base = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'PROGRAM_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../../../.." && pwd -P)',
  ]
  for (const [old, current] of [['packages/tooling/hep-deploy/platform-support/hep', 'apps/cli/hep'], ['packages/tooling/hep-deploy/platform-support/test.sh', 'scripts/test/run']]) {
    const forwarding = [...base, `exec "$PROGRAM_ROOT/${current}" "$@"`].join('\n')
    if (read(old)?.toString('utf8').trim() !== forwarding) findings.push({ path: old, message: `旧路径只能将参数原样交给 ${current}` })
  }
  if (read('platform/hep.mts')) findings.push({ path: 'platform/hep.mts', message: '旧 CLI 分派实现已迁移到 apps/cli' })
  const config = 'apps/cli/config.mts', retiredConfig = 'platform/env/cli.mts', configDispatcher = 'apps/cli/hep.mts'
  if (!launcher.includes("join(CLI_ROOT, 'paths.mts')") || launcher.includes('paths-cli.mts')) {
    findings.push({ path: configDispatcher, message: '产品 paths 命令须分派到应用的 TypeScript 入口' })
  }
  if (read(retiredConfig)) findings.push({ path: retiredConfig, message: `配置命令已迁移至 ${config}` })
  if (!read(config)) findings.push({ path: config, message: '缺少配置命令的 TypeScript 入口' })
  if (!launcher.includes("join(CLI_ROOT, 'config.mts')")) {
    findings.push({ path: configDispatcher, message: `配置命令须使用 ${config}` })
  }
  return findings
}

export function checkProductCli(read: Context['read'], allFiles: readonly string[] = []): Finding[] {
  const launcher = read('apps/cli/hep.mts')?.toString('utf8') ?? ''
  const findings = checkCoreCliEntrypoints(read, launcher)
  findings.push(...checkEngineeringScripts(read, launcher))
  findings.push(...checkSharedTestSupport(read, allFiles))
  findings.push(...checkMaintenanceEntrypoints(read))
  findings.push(...checkDshMaintenanceEntrypoints(read, launcher))
  findings.push(...checkTypeScriptProjects(read))
  findings.push(...checkGcEntrypoints(read, launcher))
  findings.push(...checkHostPostgresEntrypoints(read))
  findings.push(...checkManagerStartEntrypoints(read))
  findings.push(...checkNativeManagerHandoff(read))
  findings.push(...checkBusinessReadinessEntrypoint(read))
  findings.push(...checkProfileToolLayout(read))
  findings.push(...checkNativePackageLinkTool(read))
  findings.push(...checkWorkspaceExtensionLayout(read))
  findings.push(...checkAgentAccessConnector(read))
  findings.push(...checkOfflineKnowledgeEntrypoint(read))
  const modelBinding = 'packages/runtime/hep-business-runtime/adapter/model-binding-runtime.mts'
  if (!read(modelBinding)) findings.push({ path: modelBinding, message: '缺少 Runtime 角色模型绑定' })
  findings.push(...checkSourceRoutes(read, [
    ['packages/tooling/hep-deploy/build/runtime-bundles.mts', [`join(program, '${modelBinding}')`, "join(outputDirectory, 'model-binding-runtime.js')"]],
    ['packages/tooling/hep-deploy/build/platform-bundles.mts', ["...modelBindingRuntimeOptions, outfile: 'lib/model-binding-runtime.js'"]],
    ['packages/runtime/hep-business-runtime/adapter/evaluation-implementation.mts', [`'${modelBinding}'`, "'packages/tooling/hep-deploy/platform-support/plugin/lib/model-binding-runtime.js'"]],
  ], ['src/models/binding-runtime.ts'], 'Runtime 角色模型绑定构建与评测摘要须使用现行源码和制品'))
  findings.push(...checkNativeProfilePreparation(read))
  findings.push(...checkBuildToolEntrypoints(read))
  findings.push(...checkNativeManagerArtifacts(read))
  findings.push(...checkPlatformLifecycleEntrypoint(read, launcher))
  findings.push(...checkCliWorkspaceDeclaration(read))
  const retiredModelCli = 'packages/runtime/hep-business-runtime/adapter/managed-launch-model-policy.mts'
  if (read(retiredModelCli)) findings.push({ path: retiredModelCli, message: '模型策略使用生产读取合同，测试专用命令已退役' })
  for (const entry of ['apps/cli/agent.mts', 'apps/cli/agent-management.mts']) {
    if (!read(entry)) findings.push({ path: entry, message: '缺少产品 CLI 的智能体入口或装配' })
  }
  for (const retired of ['packages/tooling/hep-deploy/platform-support/plugin/src/agents/cli.ts', 'packages/tooling/hep-deploy/platform-support/plugin/src/agents/index.ts']) {
    if (read(retired)) findings.push({ path: retired, message: '智能体 CLI 及装配已迁至 apps/cli' })
  }
  if (!launcher.includes("join(CLI_ROOT, 'agent.mts')")) {
    findings.push({ path: 'apps/cli/hep.mts', message: 'hep agent 须调用应用内的 agent.mts' })
  }
  return findings
}

export function checkEvaluationRuntime(read: Context['read'], allFiles: readonly string[]): Finding[] {
  const adapter = 'packages/runtime/hep-business-runtime/adapter/'
  const retired = ['dsh-eval', 'run_record.py', 'scenario_analysis.py', 'evaluation_asset.py', 'preflight-access.py', 'mutation-receipt.py']
    .map(name => adapter + name).concat(['packages/host/hep-compute-variants/tools/evaluation_contract.py', 'packages/host/hep-compute-variants/tools/validate_experiment.py',
      'packages/host/hep-compute-variants/tools/validate_experiment.mts', 'packages/host/hep-compute-variants/tools/validate_repository.py', 'packages/host/hep-compute-variants/tools/validate-repository.mts',
      'packages/host/hep-compute-variants/tools/requirements.txt', 'packages/host/hep-compute-variants/tools/kev-data/platform_export.py', 'packages/host/hep-compute-variants/tools/test_validate_repository.mjs'])
  const required = ['dsh-eval.mts', 'run-record.mts', 'scenario-analysis.mts', 'source-contract.mts', 'evaluation-instance.mts',
    'preflight-access.mts', 'mutation-receipt.mts', 'evaluation-input.mts', 'evaluation-implementation.mts'].map(name => adapter + name)
  const references: Record<string, string[]> = {
    'apps/cli/hep': ['agent:cases/*', 'agent:runs/*', 'agent:eval/*', 'agent:datasets/*'],
    'apps/cli/hep.mts': ['dsh-eval.mts'],
    [adapter + 'dsh-eval.mts']: ['@harness-engineering-platform/hep-evaluation/frozen-input'],
    [adapter + 'run-record.mts']: ['@harness-engineering-platform/hep-evaluation/frozen-input',
      '@harness-engineering-platform/hep-evaluation/comparison', '@harness-engineering-platform/hep-evaluation/run-report', 'evaluationIoEntry(service)'],
    [adapter + 'evaluation-implementation.mts']: ['packages/host/hep-context/contracts/program-io.ts', "programIoEntry(root, 'evaluation-io')",
      'packages/host/hep-evaluation/contracts/evaluation-file.ts', 'packages/host/hep-evaluation/contracts/run-evidence-files.ts'],
    [adapter + 'validate-experiment.mts']: ['@harness-engineering-platform/hep-evaluation/experiment-validation',
      "from './scenario-analysis-source.mts'"],
    'packages/host/hep-evaluation/src/evaluation.ts': ['dsh-eval.mts'],
    'packages/host/hep-evaluation/src/frozen-input.ts': [],
    [adapter + 'verify-load.sh']: ['source-contract.mts', 'preflight-access.mts', 'mutation-receipt.mts'],
  }
  const kevOwner = 'packages/host/hep-compute-variants/'
  const dataTools = ['packages/host/hep-evaluation/contracts/experiment-validation.ts', 'scripts/check/validate-repository.mts',
    kevOwner + 'contracts/platform-export.ts', kevOwner + 'src/kev-data/platform-export-validation.mts', kevOwner + 'src/kev-data/native-input.mts']
  const scoped = new Set([...required, ...dataTools, ...Object.keys(references), ...allFiles.filter(path =>
    path.startsWith(adapter) && /^(?:dsh-eval|run-record|scenario-analysis|evaluation-)[\w.-]*\.(?:mts|mjs)$/.test(path.slice(adapter.length)))])
  const legacy = /\b(?:run_record\.py|scenario_analysis\.py|evaluation_asset\.py|evaluation_contract\.py|mutation-receipt\.py|preflight-access\.py|source_contract\.py|platform_export\.py)\b|['"`]dsh-eval['"`]|\b(?:HEP_PYTHON|HARNESS_PYTHON)\b|\bpython(?:3(?:\.\d+)?)?\b(?![.-])/
  const restored = retired.filter(path => read(path)).map(path => ({ path, message: '已退役的评测与仓库校验工具或依赖禁止重新纳入平台' }))
  return [...restored, ...[...scoped].flatMap(path => {
    const file = read(path)
    if (!file) return [{ path, message: 'H06 缺少 TypeScript 运行或校验入口' }]
    const content = file.toString()
    if (path === 'apps/cli/hep.mts') {
      return /\beval:\s*\{[^\n]*effectiveNode[^\n]*dsh-eval\.mts/.test(content) ? [] : [{ path, message: 'H06 CLI 必须使用 Node.js 执行 dsh-eval.mts' }]
    }
    if (path === 'apps/cli/hep' && !['eval:*', ...references[path]].every(entry =>
      content.split('\n').some(line => line.includes(entry) && line.includes('--node-only')))) {
      return [{ path, message: 'H06 CLI 正常路径不得要求初始化 Python 环境' }]
    }
    if (path === adapter + 'run-record.mts' && content.includes('packages/tooling/hep-deploy/platform-support/store/evaluation-io-cli.mts')) {
      return [{ path, message: 'Run 记录必须按所选服务程序根解析评测存储子进程' }]
    }
    if ((references[path] ?? []).some(entry => !content.includes(entry)) || legacy.test(content)) {
      return [{ path, message: 'H06 运行和校验工具必须走 TypeScript 入口，禁止恢复旧 Python 调用链' }]
    }
    return []
  })]
}

export function checkProfileBundleRuntime(read: Context['read']): Finding[] {
  const adapter = 'packages/runtime/hep-business-runtime/adapter/'
  const consumers = [
    ['profile-bundles', ['profile-compat.mts', 'prepare-verification-home.mjs', 'standalone/bootstrap.mts',
      'instance-load-observer.ts', 'instance-assets.ts', 'verify-load.mjs']],
    ['profile-bundle-load', ['instance-load-observer.ts', 'instance-assets.ts', 'verify-load.mjs']],
  ] as const
  const findings: Finding[] = []
  for (const [name, users] of consumers) {
    const retired = name + '.mjs', current = name + '.mts'
    if (read(adapter + retired)) findings.push({ path: adapter + retired, message: '禁止恢复已退役的 Profile Bundle 源码' })
    if (!read(adapter + current)) findings.push({ path: adapter + current, message: '缺少 Profile Bundle 的 TypeScript 源码' })
    for (const user of users) {
      const path = adapter + user
      const source = read(path)?.toString('utf8') ?? ''
      if (!source.includes(current) || source.includes(retired)) findings.push({ path, message: `当前 Profile 装配须使用 ${current}` })
    }
  }
  return findings
}

export function checkResearchInspection(read: Context['read']): Finding[] {
  const oldRoot = 'packages/host/hep-compute-variants/tools/'
  const owner = 'packages/host/hep-engineering'
  const privateRoot = owner + '/src/source-inspection/'
  const entry = privateRoot + 'inspect-source.mts'
  const manifest = owner + '/package.json'
  const specifier = './source-inspection'
  const target = './contracts/source-inspection.ts'
  const contract = owner + '/contracts/source-inspection.ts'
  const parts = ['report', 'stream', 'tar', 'zip'].map(name => `inspect-source-${name}.mts`)
  const retired = ['inspect-source.mts', 'inspect_source.py', 'test_inspect_source.mjs', ...parts].map(name => oldRoot + name)
  retired.push(owner + '/src/legacy-import-inspection.ts')
  const findings: Finding[] = retired.filter(path => read(path)).map(path => ({ path, message: '来源清点已归 H05，移除旧实现和测试' }))
  for (const path of [entry, ...parts.map(name => privateRoot + name)]) {
    if (!read(path)) findings.push({ path, message: '缺少 H05 来源清点的 TypeScript 源码' })
  }
  try {
    const { exports } = JSON.parse(read(manifest)?.toString() ?? '{}')
    if (exports?.[specifier] !== target) throw new Error()
  } catch {
    findings.push({ path: manifest, message: 'H05 应声明来源清点的 TypeScript 公开入口' })
  }
  const exposed = read(contract)?.toString('utf8') ?? ''
  const cli = 'if (import.meta.main) process.exitCode = await runInspectionCli(process.argv.slice(2))'
  if (!exposed.includes("from '../src/source-inspection/inspect-source.mts'") || !exposed.includes(cli)) {
    findings.push({ path: contract, message: 'H05 来源清点公开入口应装载本包实现并可由 Node.js 执行' })
  }
  const rpc = owner + '/src/index.ts'
  if (read(rpc)?.toString('utf8').includes("'legacy/inspect'")) {
    findings.push({ path: rpc, message: '历史来源清点使用独立 CLI，平台服务不暴露旧站点资料' })
  }
  return findings
}
