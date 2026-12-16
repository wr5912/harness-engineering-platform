import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { platformServiceRoot } from '../../../packages/host/hep-context/contracts/paths.ts'
import { redactInstanceText } from '../../../packages/host/hep-context/contracts/redaction.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { observeSwitchedContainer, prepareManagedAssetExpectation, RequiredManagedAssetLoadError,
  verifyManagedAssetReceipt } from './managed-instance-switch-runtime.mts'
import { readManagedInstanceTarget } from './managed-instance-target.mts'

type Request = { action: 'prepare' | 'verify'; name: string; dataRoot: string; contract: Record<string, unknown>;
  expectation?: ReturnType<typeof prepareManagedAssetExpectation> }

async function managedStartupAssetReceipt(request: Request, signal: AbortSignal) {
  const { name, dataRoot, action, contract, expectation } = request
  const program = platformServiceRoot(resolve(import.meta.dirname, '../../..'))
  const target = readManagedInstanceTarget(program, dataRoot, name, signal)
  if (action === 'prepare') return prepareManagedAssetExpectation(target, contract)
  if (action !== 'verify' || !expectation) throw new Error('实例启动资产检查参数无效')
  const generation = await observeSwitchedContainer(target, signal)
  if (!generation?.running || generation.image !== target.manifest.image_id) throw new Error('目标实例未确认属于当前镜像的运行代次，未记录加载成功')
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
