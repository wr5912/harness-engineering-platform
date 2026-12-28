import { previewAgentPackage, packAgent } from '@harness-engineering-platform/hep-deploy/agent-pack'
import { background } from '@harness-engineering-platform/hep-context/background'

const controller = new AbortController()
process.on('SIGTERM', () => controller.abort(new Error('导出已取消')))
let started = false
function finish(payload: object, code: number) {
  if (!process.connected || !process.send) { process.exit(code); return }
  process.send(payload, error => process.exit(error ? 1 : code))
}
async function run(message: any) {
  try {
    const hooks = { signal: controller.signal, offline: message.input.mode === 'offline' || process.env.HEP_OFFLINE === '1',
      onProgress: (progress: unknown) => process.send?.({ type: 'progress', progress }) }
    const result = message.command === 'preview' ? previewAgentPackage(message.input) : await packAgent(message.input, hooks)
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
