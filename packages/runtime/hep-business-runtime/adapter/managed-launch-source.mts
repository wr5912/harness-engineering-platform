import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { prepareManagedMount } from './managed-artifacts.mts'
import { projectMcpFixture } from './mcp-fixture.mts'
import type { JsonMap } from './run-record-files.mts'

type Options = { repo: string; analysis?: string | null; business?: string | null; fixtureFile?: string | null;
  switchFrom?: string | null; replace?: boolean; dryRun?: boolean }

export function managedLaunchSource(contract: JsonMap, { repo, analysis, business, fixtureFile, switchFrom, replace }: Options) {
  if (contract.variant_id && !contract.source_ref) throw new Error('变体实例须使用已冻结的 Git 提交')
  if (switchFrom && (!replace || analysis)) throw new Error('切换算力变体须使用已核对的同一业务实例和 --replace')
  const extension: JsonMap = switchFrom ? { source_switch_from: switchFrom } : {}
  if (fixtureFile) {
    if (business || analysis) throw new Error('MCP fixture 只适用于独立被测实例，不能覆盖业务或归因实例')
    const fixture = projectMcpFixture(dirname(contract.candidate_root), readFileSync(fixtureFile), repo)
    Object.assign(extension, { mcp_fixture: fixture.metadata, mcp_fixture_patch: fixture.patch })
  }
  if (contract.profile === 'sdk') throw new Error('SDK 版本使用 sdk-run 提交真实输入，不启动空闲 Web 服务')
  return extension
}

function declaresManagedAssets(directory: string) {
  if (!existsSync(directory)) return false
  return Boolean(lstatSync(join(directory, 'artifacts.json'), { throwIfNoEntry: false })
    || readdirSync(directory).some(name => existsSync(join(directory, name, 'package.json'))))
}

export function materializeManagedLaunchMount(contract: JsonMap, { repo, analysis, dryRun }: Options) {
  const { candidate_source_root: candidate, managed, source_ref: reference, source_path: path } = contract
  if (analysis || !candidate || !managed || !declaresManagedAssets(managed)) return { candidate: null, extension: {} }
  const prepared = prepareManagedMount(candidate, repo, dryRun === true, reference, path)
  return { candidate: dryRun ? candidate : null, extension: {
    managed: prepared.managed, ...(prepared.managed !== managed ? { managed_source: managed } : {}),
  } }
}

if (import.meta.main) {
  try {
    const { action, contract, options } = JSON.parse(readFileSync(0, 'utf8'))
    const result = action === 'mount' ? materializeManagedLaunchMount(contract, options) : managedLaunchSource(contract, options)
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error('DSH_LAUNCH_SOURCE_ERROR:' + (error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
  }
}
