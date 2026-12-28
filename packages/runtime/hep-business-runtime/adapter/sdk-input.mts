import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { JSON_SCHEMA, load } from '../../../tooling/hep-deploy/platform-support/plugin/node_modules/js-yaml/index.js'
import { assertSdkPromptSession, sdkDirectoryOperation, type SdkInput } from './sdk-task.mts'

function readInputValue(inputPath: string): unknown {
  const path = resolve(inputPath.startsWith('~/') ? join(homedir(), inputPath.slice(2)) : inputPath)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('SDK 输入必须来自不超过 2 MiB 的普通 JSON 文件')
  const text = readFileSync(path, 'utf8')
  let request
  try {
    request = JSON.parse(text)
    // JSON.parse 保留末次重复键；这里用现有解析器执行与原合同相同的唯一键检查。
    load(text, { schema: JSON_SCHEMA })
  } catch { throw new Error('SDK 输入 JSON 无法读取，或包含重复键') }
  return request
}

export function parseSdkPromptInput(request: any): { input: string; session_id?: string } {
  if (!request || typeof request.input !== 'string' || !request.input.trim()
    || Object.keys(request).some(key => key !== 'input' && key !== 'session_id')) {
    throw new Error('SDK 输入必须包含非空 input 文本和可选 session_id')
  }
  if (Buffer.byteLength(request.input) > 1024 * 1024) throw new Error('SDK input 文本不能超过 1 MiB')
  if ('session_id' in request && (typeof request.session_id !== 'string' || !request.session_id.trim()
    || [...request.session_id].length > 256)) throw new Error('SDK session_id 必须为非空字符串且不超过 256 个字符')
  assertSdkPromptSession(request.session_id)
  return request
}

export function readSdkInput(inputPath: string) {
  return parseSdkPromptInput(readInputValue(inputPath))
}

export function readHostSdkInput(inputPath: string): SdkInput {
  const request = readInputValue(inputPath)
  if (request && typeof request === 'object' && 'operation' in request && request.operation === sdkDirectoryOperation && Object.keys(request).length === 1) {
    return { operation: sdkDirectoryOperation }
  }
  return parseSdkPromptInput(request)
}
