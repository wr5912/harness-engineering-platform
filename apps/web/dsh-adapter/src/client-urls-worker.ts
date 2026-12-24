import { parentPort, workerData } from 'node:worker_threads'
import { transformClientUrls } from './client-urls.ts'

const { productTitle } = workerData as { productTitle?: string }
const decoder = new TextDecoder()
const encoder = new TextEncoder()
parentPort!.on('message', ({ id, source }: { id: number; source: ArrayBuffer }) => {
  try {
    const code = transformClientUrls(decoder.decode(source))
    const script = productTitle === undefined ? code
      : code.replace('const productTitle = "DeepSeek Harness";', `const productTitle = ${JSON.stringify(productTitle)};`)
    const body = encoder.encode(script)
    parentPort!.postMessage({ id, body }, [body.buffer])
  } catch { parentPort!.postMessage({ id }) }
})
