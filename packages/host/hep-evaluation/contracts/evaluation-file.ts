import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { parseEvaluationDocument } from '@harness-engineering-platform/hep-assets/evaluation-document'

const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const text = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)

export function loadEvaluation(path: string) {
  let fd: number
  try { fd = openSync(path, fileFlags) }
  catch (error) { throw new Error(`缺少实体评测文件：${path}`, { cause: error }) }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`缺少实体评测文件：${path}`)
    return parseEvaluationDocument(text(readFileSync(fd)))
  } finally { closeSync(fd) }
}
