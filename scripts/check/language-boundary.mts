import { lstatSync, readlinkSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { lfxHistoricalRuntimePath, lfxPythonModuleValidator, lfxRuntimeResourcePath } from '../../packages/host/hep-mcp/contracts/lfx-runtime-layout.ts'
import { lfxDraftFlowPath, lfxPythonModulePath } from '../../packages/host/hep-mcp/contracts/lfx-python-path.ts'
import { pluginCatalogSourcePath } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import type { Check, Context, Finding } from './types.mts'

const retiredInstanceFiles = [
  ['packages/runtime/hep-business-runtime/adapter/dsh-dev', 'packages/runtime/hep-business-runtime/adapter/managed-instance-up.mts'],
  ['packages/runtime/hep-business-runtime/adapter/source_contract.py', 'packages/runtime/hep-business-runtime/adapter/source-contract.mts'],
  ['packages/runtime/hep-business-runtime/adapter/workspace_paths.py', 'packages/host/hep-context/contracts/paths.ts'],
  ['packages/runtime/hep-business-runtime/adapter/test_dsh_dev.py', 'packages/runtime/hep-business-runtime/adapter/test_managed_instance_launch_confirmation.mjs'],
  ['packages/runtime/hep-business-runtime/adapter/test_business_startup.py', 'packages/runtime/hep-business-runtime/adapter/test_managed_launch_business.mjs'],
  ['packages/runtime/hep-business-runtime/adapter/test_source_contract.py', 'packages/runtime/hep-business-runtime/adapter/test_source_contract.mjs'],
  ['packages/runtime/hep-business-runtime/adapter/test_source_contract_strict.py', 'packages/runtime/hep-business-runtime/adapter/test_source_contract.mjs'],
  ['packages/runtime/hep-business-runtime/adapter/test_workspace_paths.py', 'packages/tooling/hep-deploy/platform-support/plugin/test/workspace-paths.test.mjs'],
  ['packages/runtime/hep-business-runtime/adapter/test_instance_reload.py', 'packages/runtime/hep-business-runtime/adapter/test_managed_instance_reload.mjs'],
  ['packages/runtime/hep-business-runtime/adapter/test_harness_runtime.py', 'packages/runtime/hep-business-runtime/adapter/test_managed_launch_assembly.mjs'],
  ['packages/runtime/hep-business-runtime/adapter/test_native_compose.py', 'packages/runtime/hep-business-runtime/adapter/test_managed_launch_assembly.mjs'],
  ['packages/runtime/hep-business-runtime/adapter/test_runtime_configuration.py', 'packages/runtime/hep-business-runtime/adapter/test_managed_launch_assembly.mjs'],
  ['packages/runtime/hep-business-runtime/adapter/test_deployment_environment.py', 'packages/runtime/hep-business-runtime/adapter/test-managed-launch-environment.mts'],
  ['packages/runtime/hep-business-runtime/adapter/test_build_network.py', 'packages/runtime/hep-business-runtime/adapter/test-image-build-network.mts'],
  ['packages/runtime/hep-business-runtime/adapter/test_build_diagnostics.py', 'packages/runtime/hep-business-runtime/adapter/test-image-build-diagnostics.mts'],
  ['packages/runtime/hep-business-runtime/adapter/test_image_inputs.py', 'packages/runtime/hep-business-runtime/adapter/test-image-inputs.mts'],
  ['packages/runtime/hep-business-runtime/adapter/test_download_sources.py', 'packages/runtime/hep-business-runtime/adapter/test-image-download-sources.mts'],
  ['packages/runtime/hep-business-runtime/adapter/test_source_fetch.py', 'packages/runtime/hep-business-runtime/adapter/test-image-source-fetch.mts'],
  ['packages/runtime/hep-business-runtime/adapter/test_runtime_fonts.py', 'packages/runtime/hep-business-runtime/adapter/test-runtime-fonts.mts'],
  ['tests/business_fixture.py', 'packages/runtime/hep-business-runtime/adapter/test_dsh_eval_access.mjs'],
] as const
const retiredTools = [
  ['.agents/skills/ai-correction-log/scripts/record_correction.py', '.agents/skills/ai-correction-log/scripts/record-correction.mts'],
  ['packages/host/hep-compute-variants/tools/inspect_source.py', 'packages/host/hep-engineering/src/source-inspection/inspect-source.mts'],
  ['platform/dsh-platform-internal.py', 'packages/tooling/hep-deploy/profile/prepare.mts'],
  ['platform/test_dsh_platform.py', 'tests/platform/lifecycle.test.mjs'],
  ['platform/test_prebuilt_prepare.py', 'packages/tooling/hep-deploy/test/profile/prepare.test.mts'],
  ['packages/tooling/hep-deploy/platform-support/mcp/lfx/smoke.py', 'tests/platform/hep-mcp/mcp-lfx-assets.test.mjs'],
  ['packages/runtime/hep-business-runtime/adapter/instance_startup.py', 'packages/runtime/hep-business-runtime/adapter/instance-startup.json'],
  ['mcp/validate_catalog.py', 'mcp/validate-catalog.mts'],
  ['mcp/validate_sources.py', 'mcp/validate-sources.mts'],
  ['skills/reviewing-agent-skills/scripts/inspect_skill.py', 'skills/reviewing-agent-skills/scripts/inspect-skill.mts'],
  ['tests/test_method_contracts.py', 'tests/method-contracts.test.mjs'],
  ['tools/check_harness_mcp.py', 'tools/check-harness-mcp.mts'],
  ['tools/check_agents.py', 'tools/check-agents.mts'],
  ['tools/hep_check.py', 'tools/hep-check.mts'],
] as const
const platformSource = /^(?:platform|runtime|plugins)\/.*\.(?:py|mjs|sh)$/
const testFile = /(?:^|\/)(?:test|test[-_][^/]*)\.(?:[cm]?[jt]sx?|py)$|\.test\.[cm]?[jt]sx?$|_test\.py$/
const fixtures = /(?:^|\/)(?:test|tests|fixtures|bootstrap)(?:\/|$)|(?:^|\/)(?:bootstrap-[^/]+|[^/]+-bootstrap)\.sh$/
const managedSource = /^(?:(?:apps|examples|packages|platform|plugins|runtime|scripts|tools|tests)\/|(?:\.agents\/)?skills\/[^/]+\/(?:scripts|tests)\/|mcp\/[^/]+\.py$|mcp\/tests\/)/
const dataMcpSource = /^mcp\/(?:compositions|extensions|shared|tests)\//
const lfxPythonFixture = /^mcp\/(?:shared\/[a-z0-9-]+\/tests|tests\/[a-z0-9-]+)\/fixtures\/[a-zA-Z0-9_-]+\.py$/
const pythonShebang = /^#![^\r\n]*\bpython(?:3(?:\.\d+)?)?\b/
const externalSamples = /^examples\/cross-framework\/fixtures\/agent-migration\/agentscope\/(?:agent|version_tool)\.py$/
const kevOwner = 'packages/host/hep-compute-variants/'
const kevDataTests = kevOwner + 'tests/kev-data/'
const retiredKevData = 'packages/host/hep-compute-variants/tools/kev-data/'
const fixedKevSource = kevOwner + 'assets/kev-data/upstream/split_data.py'
const kevHomeScripts = 'skills/kev-training/scripts/'
const nativeKevAdapter = kevHomeScripts + 'check_encoding.py'
const nativeLfxSources = ['server.py', 'hep_lfx.py', lfxPythonModuleValidator]
const legacyLfxServer = `${lfxHistoricalRuntimePath}/server.py`
const lfxEngineParts = new Set([...nativeLfxSources.map(file => `${lfxRuntimeResourcePath}/${file}`),
  legacyLfxServer])

function legacyLfxPaths({ root, point, read, git }: Context): Finding[] {
  const findings = ['flow_fixtures.py', 'test_runtime.py', 'python-runtime.json', 'requirements.in', 'hep_lfx.py', 'requirements.txt', lfxPythonModuleValidator]
    .map(file => `${lfxHistoricalRuntimePath}/${file}`)
    .filter(path => read(path) || (point !== 'H' && lstatSync(join(root, path), { throwIfNoEntry: false })))
    .map(path => ({ path, message: 'LFX 源码、测试和依赖由 H03 持有，移除已退役的旧路径' }))
  const target = `${lfxRuntimeResourcePath}/server.py`
  const expected = relative(dirname(legacyLfxServer), target)
  const prior = read(legacyLfxServer)
  if (point === 'H') {
    const stagedMode = (path: string) => git(['ls-files', '--stage', '--', path]).slice(0, 6)
    if (!prior || (prior.toString('utf8') === expected && stagedMode(legacyLfxServer) === '120000'
      && read(target) && stagedMode(target).startsWith('100'))) return findings
  } else {
    const path = join(root, legacyLfxServer)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if ((!stat && !prior) || (stat?.isSymbolicLink() && readlinkSync(path) === expected
      && lstatSync(join(root, target), { throwIfNoEntry: false })?.isFile())) return findings
  }
  findings.push({ path: legacyLfxServer, message: '旧制品的 LFX 入口只允许链接到 H03 的 server.py' })
  return findings
}

const managedRuntime = 'packages/runtime/hep-business-runtime/adapter/'
const retiredInstancePaths = new Set<string>(retiredInstanceFiles.map(([path]) => path))

function pythonInstanceFiles(files: string[], read: Context['read']): Finding[] {
  return files.flatMap(path => {
    if (!path.startsWith(managedRuntime) || retiredInstancePaths.has(path)) return []
    const content = read(path)
    if (!content || !path.endsWith('.py') && !pythonShebang.test(content.subarray(0, 512).toString('utf8'))) return []
    return [{ path, message: 'DSH 宿主运行适配器的自有工具和测试使用 TypeScript' }]
  })
}

function retiredInstanceConsumers(read: Context['read']): Finding[] {
  if (!read(managedRuntime + 'managed-instance-up.mts')) return []
  const consumers = ['apps/cli/hep.mts', 'packages/host/hep-instances/src/rpc.ts', 'packages/host/hep-instances/src/operations.ts',
    managedRuntime + 'managed-instance-reload.mts']
  const retiredRunner = /['"](?:(?:runtime\/adapters\/dsh-container|packages\/runtime\/hep-business-runtime\/adapter)\/)?dsh-dev['"]/
  return consumers.flatMap(path => retiredRunner.test(read(path)?.toString('utf8') ?? '')
    ? [{ path, message: '平台实例启动与重载使用 TypeScript 实例命令，移除 Python 运行器分派' }] : [])
}

function retiredKevImplementations(files: Context['files'], read: Context['read']): Finding[] {
  const retiredHomeFiles = [
    ['training_plan.py', kevOwner + 'contracts/training-plan.ts'],
    ['tests/test_legacy_handoff.py', kevDataTests + 'test_kev_training_plan.mts'],
    ['tests/test_training_plan.py', kevDataTests + 'test_kev_training_plan.mts'],
    ['tests/test_encoding_contract.py', kevDataTests + 'test_kev_encoding_contract.mts'],
    ['tests/snapshot_fixture.py', kevDataTests + 'synthetic-snapshot.mts'],
    ['tests/test_vendor_references.py', kevHomeScripts + 'tests/vendor-references.test.mts'],
  ]
  return [
    ...files.filter(path => path.startsWith(retiredKevData) && read(path)).map(path => ({ path,
      message: 'KEV 数据工具、测试与原件已归 H16，请使用所属包的入口和资源' })),
    ...retiredHomeFiles.filter(([old]) => read(kevHomeScripts + old)).map(([old, current]) => ({
      path: kevHomeScripts + old, message: `KEV 已由 ${current} 接管，移除旧 Python 文件`,
    })),
  ]
}

function implementationLanguage(path: string, read: Context['read'], addedAtCommit: boolean, dataMcp: boolean): Finding[] {
  if (lfxEngineParts.has(path) || externalSamples.test(path) || path === fixedKevSource || path === nativeKevAdapter) return []
  if (dataMcp && lfxPythonFixture.test(path)) return []
  const content = dataMcp || managedSource.test(path) ? read(path) : undefined
  if (content && (path.endsWith('.py') || pythonShebang.test(content.subarray(0, 512).toString('utf8')))) {
    if (path.startsWith(managedRuntime)) return []
    return [{ path, message: dataMcp
      ? '数据仓 Python 业务模块须由 LFX 根流程登记，扩展、工具和回归入口使用 TypeScript'
      : '平台自有工具与测试使用 TypeScript，Python 外部边界按具体文件登记' }]
  }
  if (addedAtCommit && platformSource.test(path) && !testFile.test(path) && !fixtures.test(path)) {
    return [{ path, message: '将新增平台源码改为 TypeScript，测试夹具和引导脚本按目录归属保留' }]
  }
  return []
}

function declaredLfxPythonModules({ allFiles, read }: Context) {
  const paths = new Set<string>()
  for (const path of allFiles) {
    const composition = lfxDraftFlowPath.exec(path)?.[1]
    if (!composition) continue
    const source = read(path)
    if (!source) continue
    try {
      const hep = JSON.parse(source.toString('utf8'))?.metadata?.hep
      if (hep?.typescript !== undefined || !hep?.modules || typeof hep.modules !== 'object' || Array.isArray(hep.modules)) continue
      const sources = Object.entries(hep.modules).map(([name, entry]) => lfxPythonModulePath(composition, name, entry))
      for (const entry of sources) paths.add(entry)
    } catch {
      // 无法读取的模块声明不授予语言例外。
    }
  }
  return paths
}

export const languageBoundary: Check = {
  id: 'C-TS-01', scope: 'files', points: ['H', 'L', 'B'], mode: 'block',
  run: context => {
    const { point, files, added, read } = context
    const findings = [
      ...retiredInstanceFiles.filter(([old]) => read(old)).map(([path, current]) => ({ path,
        message: `改用 ${current}，移除旧 Python 工具与调用` })),
      ...retiredTools.filter(([old, current]) => read(old) && read(current)).map(([path, current]) => ({ path,
        message: `已由 ${current} 接管，移除旧 Python 工具与调用` })),
      ...pythonInstanceFiles(files, read),
      ...retiredInstanceConsumers(read),
      ...retiredKevImplementations(files, read),
      ...legacyLfxPaths(context),
    ]
    const reported = new Set(findings.map(finding => finding.path))
    const platformProgram = read(pluginCatalogSourcePath) !== undefined
    const platformData = read('mcp/compositions.json') !== undefined
    const pythonAssets = platformData ? context.allFiles.filter(path => dataMcpSource.test(path) && path.endsWith('.py')) : []
    const registered = pythonAssets.length ? declaredLfxPythonModules(context) : new Set<string>()
    for (const path of new Set([...files, ...pythonAssets])) {
      const addedAtCommit = point === 'H' && added.has(path)
      const dataMcp = platformData && dataMcpSource.test(path)
      if (!reported.has(path) && !registered.has(path)
        && (platformProgram || dataMcp || addedAtCommit || path.startsWith(kevHomeScripts))) {
        findings.push(...implementationLanguage(path, read, addedAtCommit, dataMcp))
      }
    }
    return findings
  },
}
