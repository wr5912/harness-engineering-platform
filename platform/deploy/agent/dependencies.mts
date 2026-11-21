import { createRequire, isBuiltin } from 'node:module'
import { candidateFiles } from '../../plugin/src/tasks/files.ts'
import { businessAgentsRoot } from '../../plugin/src/workspace.ts'
import { dependencyPackages, pythonPackages } from './snapshot.mts'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { standardDependencies } from '../../../runtime/adapters/dsh-container/standard-dependencies.mts'
import type { AgentPackageInput, AgentSourceSnapshot } from './types.mts'

export const platformMcpServerPackages = ['@modelcontextprotocol/server', '@modelcontextprotocol/node']

/** 导出只使用标准镜像已锁定的第三方依赖，不复制宿主 node_modules 或 venv。 */
export function runtimeDependencies(input: AgentPackageInput, snapshot: AgentSourceSnapshot) {
  if (!snapshot.dependencies.length) return []
  const catalog = standardDependencies(input.programRoot)
  return snapshot.dependencies.map(dependency => {
    let missing: string[]
    if (dependency.kind === 'python') {
      const declared = dependency.requirements ?? []
      missing = dependency.unresolved ? ['未解析的 Python 环境声明'] : catalog.python(declared)
    } else {
      const path = dependency.path.startsWith('candidate/') ? dependency.path.slice(10) : `dsh/${dependency.path}`
      const pkg = JSON.parse(readFileSync(join(snapshot.candidate, path, 'package.json'), 'utf8'))
      missing = catalog.node(pkg, dependency.dependencies)
    }
    return { ...dependency, ready: missing.length === 0, reason: missing.length ? `标准镜像尚未包含兼容依赖：${missing.join('、')}；请更新平台 Runtime 依赖锁并重建共享标准镜像` : undefined }
  })
}

/** 标准部分必须覆盖业务仓全部当前 Harness，以及平台注入业务容器的入口。 */
export function assertStandardRuntimeDependencies(programRoot: string, assetRoot: string) {
  const catalog = standardDependencies(programRoot)
  const { load } = createRequire(join(programRoot, 'platform/plugin/package.json'))('js-yaml')
  const directory = join(programRoot, 'runtime/adapters/dsh-container/standalone-deps')
  const runtime = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  const lockedNode = runtime.dependencies
  const lock = JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8'))
  for (const name of platformMcpServerPackages) {
    const declared = [runtime.dependencies, runtime.optionalDependencies, runtime.devDependencies, runtime.peerDependencies]
      .some(dependencies => Object.hasOwn(dependencies ?? {}, name))
    const locked = Object.entries<{ name?: string }>(lock.packages ?? {})
      .some(([path, pkg]) => `/${path}`.endsWith(`/node_modules/${name}`) || pkg.name === name)
    if (declared || locked) throw new Error(`共享标准 Runtime 不允许包含 MCP 服务端依赖：${name}`)
  }
  for (const [name, version] of Object.entries(lockedNode)) {
    const item = lock.packages?.['node_modules/' + name]
    if (lock.packages?.['']?.dependencies?.[name] !== version || item?.version !== version || !item.integrity) {
      throw new Error(`标准 Runtime 依赖锁不一致或缺少完整性摘要：${name}@${version}`)
    }
  }
  const repository = businessAgentsRoot(assetRoot)
  const agents = join(repository, 'agents')
  const require = createRequire(join(programRoot, 'platform/plugin/package.json'))
  const { buildSync } = require('esbuild')
  const specifiers = (path: string, bundle = false): string[] => {
    const result = buildSync({ entryPoints: [path], bundle, ...(bundle ? { packages: 'external' } : {}), platform: 'node', format: 'esm', write: false, metafile: true, logLevel: 'silent' })
    return [...new Set(Object.values(result.metafile.outputs).flatMap((output: any) => output.imports.map((item: any) => item.path)) as string[])]
      // workflow-runtime 由业务构建器内联 SDK；DSH 原生包由固定上游构建提供。
      .filter(name => !name.startsWith('.') && !name.startsWith('/') && !isBuiltin(name) && !name.startsWith('@deepseek-ai/') && name !== '@harness-platform/workflow-runtime')
  }
  const problems: string[] = []
  const checkedAgents: string[] = []
  const imports = new Set<string>()
  const python = new Set<string>()
  if (!existsSync(agents)) throw new Error(`业务仓缺少 agents 目录：${agents}`)
  for (const entry of readdirSync(agents, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const candidate = join(agents, entry.name)
    if (!existsSync(join(candidate, 'harness.yaml'))) continue
    const harness = load(readFileSync(join(candidate, 'harness.yaml'), 'utf8')) as any
    checkedAgents.push(entry.name)
    const extra = harness?.project_workspace?.path
    const input = { programRoot, assetRoot, arch: process.arch === 'arm64' ? 'arm64' : 'amd64' } as AgentPackageInput
    const dependencies = [...dependencyPackages(candidate, input, extra ? [extra] : []), ...pythonPackages(candidate, input, extra ? [extra] : [])]
    for (const dependency of dependencies) {
      if (dependency.kind === 'python') for (const line of dependency.requirements ?? []) python.add(line.split(' --hash=')[0].trim())
      else for (const name of dependency.dependencies) imports.add(name)
    }
    // 无 package.json 的业务脚本也必须声明可装载的第三方模块；不能只检查清单。
    for (const file of candidateFiles(candidate, ['.venv', 'venv'])) {
      if (!/\.(?:[cm]?js|ts)$/.test(file) || /(?:^|\/)(?:test|tests|__tests__)(?:\/)|\.(?:test|spec)\./.test(file)) continue
      if (/(?:^|\/)(?:smoke-client|build)\.m?js$/.test(file)) continue
      if (!['dsh/managed/', 'dsh/workspace/', ...(extra ? [extra + '/'] : [])].some(root => file.startsWith(root))) continue
      for (const specifier of specifiers(join(candidate, file))) {
        imports.add(specifier)
        const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
        if (!Object.hasOwn(lockedNode, name)) problems.push(`${entry.name}/${file}: 未锁定第三方导入 ${specifier}`)
      }
    }
    for (const dep of runtimeDependencies(input, { candidate, dependencies } as AgentSourceSnapshot)) {
      if (!dep.ready) problems.push(`${entry.name}/${dep.path}: ${dep.reason}`)
    }
  }
  const manifest = JSON.parse(readFileSync(join(programRoot, 'platform/plugin/package.json'), 'utf8'))
  for (const name of ['mcp-client-manager.js', 'mcp-manager.js', 'business-runtime.js']) {
    const path = join(programRoot, 'platform/plugin/lib', name)
    const imported = specifiers(path, true)
    for (const specifier of imported) imports.add(specifier)
    const names = imported.map(name => name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0])
    for (const missing of catalog.node({ dependencies: { ...manifest.devDependencies, ...manifest.dependencies } }, names)) problems.push(`platform/${name}: ${missing}`)
  }
  if (!checkedAgents.length) throw new Error('未发现任何当前业务 Harness，不能跳过标准 Runtime 依赖校验')
  if (problems.length) throw new Error(`共享标准 Runtime 依赖不完整，请更新依赖锁并重建镜像：\n${problems.join('\n')}`)
  const node = lockedNode
  // 无根导出的库按实际使用的子路径验证；其余全部直接依赖也必须实际加载。
  for (const name of Object.keys(node)) if (![...imports].some(item => item.startsWith(name + '/'))) imports.add(name)
  for (const line of readFileSync(join(directory, 'requirements.txt'), 'utf8').split(/\r?\n/)) if (line.trim() && !line.startsWith('#')) python.add(line.split(' --hash=')[0].trim())
  return { agents: checkedAgents.sort(), node, imports: [...imports].sort(), python: [...python].sort() }
}
