import { workspaceLocalPath } from '../../../paths.mts'
import { previewAgentPackage, packAgent } from '../../../deploy/agent/pack.mts'
import { prepareAgentResources } from '../../../deploy/agent/prepare.mts'
import { prepareRuntimeImage } from '../../../deploy/prepare.mts'
import { prepareDockerResources } from '../../../deploy/docker-resources.mts'
import { background } from '../background.ts'

const controller = new AbortController()
process.on('SIGTERM', () => controller.abort(new Error('导出已取消')))
let started = false
function finish(payload: object, code: number) {
  if (!process.connected || !process.send) { process.exit(code); return }
  process.send(payload, error => process.exit(error ? 1 : code))
}
async function run(message: any) {
  try {
    const hooks = { signal: controller.signal, onProgress: (progress: unknown) => process.send?.({ type: 'progress', progress }) }
    let result
    if (message.command === 'preview') result = await previewAgentPackage(message.input)
    else {
      const preview = await previewAgentPackage(message.input)
      if (!preview.resourceReady && message.input.arch === (process.arch === 'arm64' ? 'arm64' : 'amd64')) {
        const imageArchive = workspaceLocalPath(message.input.programRoot, 'runtime-images', message.input.arch, 'dsh-runtime.tar')
        await prepareRuntimeImage(message.input.programRoot, message.input.arch, imageArchive, message.input.experimentId, hooks, message.input.assetRoot)
        await prepareAgentResources({ ...message.input, imageArchive }, hooks)
      }
      const hostResources = workspaceLocalPath(message.input.programRoot, 'docker-resources', message.input.arch)
      await prepareDockerResources(message.input.arch, hostResources, hooks)
      result = await packAgent(message.input, hooks)
    }
    finish({ type: 'result', result }, 0)
  } catch (error) {
    finish({ type: 'error', message: error instanceof Error ? error.message : '导出未能完成' }, 1)
  }
}
process.on('message', (message: any) => {
  if (message?.type === 'cancel') { controller.abort(new Error('导出已取消')); return }
  if (message?.type !== 'run' || started) return
  started = true
  background('执行导出 Worker', () => run(message), { onError(type) {
    finish({ type: 'error', message: `导出 Worker 失败（${type}）` }, 1)
  } })
})
