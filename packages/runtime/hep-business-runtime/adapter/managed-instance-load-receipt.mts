import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { platformServiceRoot } from '../../../host/hep-context/contracts/paths.ts'
import { readProfileFile } from '../../../host/hep-context/contracts/profile-files.ts'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { digest, managedRuntimeFileRoot } from './instance-assets.ts'
import { switchedSource } from './managed-instance-switch-input.mts'
import { observeSwitchedContainer, prepareManagedAssetExpectation, RequiredManagedAssetLoadError,
  verifyManagedAssetReceipt, type SwitchTarget } from './managed-instance-switch-runtime.mts'
import { readManagedInstanceTarget } from './managed-instance-target.mts'

type Expectation = ReturnType<typeof prepareManagedAssetExpectation>
type Request = { name: string; dataRoot: string } & (
  { action: 'prepare'; contract: Record<string, unknown> }
  | { action: 'verify'; contract: Record<string, unknown>; expectation: Expectation }
  | { action: 'reattach' }
)

function priorAssetExpectation(target: SwitchTarget): Expectation | undefined {
  const { manifest, directory } = target, prior = manifest.asset_load
  if (prior?.ok !== true || prior.verification !== 'runtime-observer') return
  const runtime = managedRuntimeFileRoot(directory, manifest.harness_schema_version)
  const file = readProfileFile(join(runtime, 'asset-load/expected.json'))
  const expected: Expectation | undefined = file && JSON.parse(file.bytes.toString('utf8'))
  if (!expected || expected.source_id !== manifest.source_id || expected.preset_id !== manifest.session_preset
    || !(['nonce', 'source_id', 'preset_id', 'digest'] as const).every(field => {
      const value = expected[field]
      return typeof value === 'string' && value.length > 0 && value === prior[field]
    }) || !Array.isArray(expected.files) || digest(expected.files) !== prior.files_digest
    || (prior.configuration_digest !== undefined && expected.configuration_digest !== prior.configuration_digest)
    || (prior.source_files !== undefined && !isDeepStrictEqual(expected.source_files, prior.source_files))) {
    throw new Error('实例已核验的加载回执与保留的资产预期不一致')
  }
  return expected
}

async function managedStartupAssetReceipt(request: Request, signal: AbortSignal) {
  const { name, dataRoot, action } = request
  const program = platformServiceRoot(resolve(import.meta.dirname, '../../../..'))
  const target = readManagedInstanceTarget(program, dataRoot, name, signal)
  if (action === 'prepare') return prepareManagedAssetExpectation(target, request.contract)
  if (action !== 'verify' && action !== 'reattach') throw new Error('实例启动资产检查参数无效')
  const expectation = action === 'reattach' ? priorAssetExpectation(target) : request.expectation
  if (!expectation) {
    if (action === 'reattach') return { status: 'unverified' }
    throw new Error('实例启动资产检查参数无效')
  }
  const generation = await observeSwitchedContainer(target, signal)
  if (!generation?.running || generation.image !== target.manifest.image_id) throw new Error('目标实例未确认属于当前镜像的运行代次，未记录加载成功')
  const contract = action === 'reattach' ? switchedSource(dataRoot, target.manifest) : request.contract
  return verifyManagedAssetReceipt(target, new InstanceRegistry(program, dataRoot), contract, generation, expectation, signal)
}

if (import.meta.main) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.on('SIGTERM', cancel)
  process.on('SIGINT', cancel)
  try {
    const request = JSON.parse(readFileSync(0, 'utf8')) as Request
    console.log(JSON.stringify(await managedStartupAssetReceipt(request, controller.signal)))
  } catch (error) {
    const prefix = error instanceof RequiredManagedAssetLoadError ? 'DSH_ASSET_REQUIRED_PLUGIN:' : 'DSH_ASSET_LOAD_ERROR:'
    console.error(prefix + redactInstanceText((error as Error).message))
    process.exitCode = 1
  } finally {
    process.off('SIGTERM', cancel)
    process.off('SIGINT', cancel)
  }
}
