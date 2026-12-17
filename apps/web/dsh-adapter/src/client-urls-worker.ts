import { parentPort } from 'node:worker_threads'
import { transformClientUrls } from './client-urls.ts'

parentPort!.on('message', ({ id, source }: { id: number; source: string }) => {
  try { parentPort!.postMessage({ id, code: transformClientUrls(source) }) }
  catch { parentPort!.postMessage({ id }) }
})
