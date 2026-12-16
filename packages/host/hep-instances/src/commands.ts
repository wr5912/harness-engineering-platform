import { execFile as execFileCallback } from 'node:child_process'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { redactInstanceText as redact } from '@harness-engineering-platform/hep-context/redaction'
import { withoutPlatformInjectedModelCredential } from '@harness-engineering-platform/hep-context/model-credential'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'

const LOG_LIMIT = 20000
const execFile = promisify(execFileCallback)

export function bounded(text: string, limit = LOG_LIMIT): string {
  const clean = redact(text)
  return clean.length <= limit ? clean : clean.slice(-limit)
}

export function parseJsonObjects(text: string): unknown[] {
  const values: unknown[] = []
  let start = -1
  let depth = 0
  let inString = false
  let escape = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    const opening = char === '{' || char === '['
    if (start === -1) {
      if (opening) {
        start = index
        depth = 1
      }
      continue
    }
    if (escape || char === '\\') {
      escape = !escape && inString
      continue
    }
    if (char === '"') {
      inString = !inString
      continue
    }
    if (inString) continue
    depth += Number(opening) - Number(char === '}' || char === ']')
    if (depth === 0) {
      values.push(JSON.parse(text.slice(start, index + 1)))
      start = -1
    }
  }
  return values
}

export async function runDsh(assetRoot: string, args: string[], signal?: AbortSignal, modelEnvironment: Record<string, string> = {}) {
  const operation = args[0]
  if (!['up', 'logs', 'ps', 'url', 'stop', 'reload', 'delete', 'provider-rebind', 'sdk-register'].includes(operation)) throw new Error('未知的实例命令')
  const program = programRoot(), dataRoot = resolve(assetRoot)
  const executable = process.env.HEP_NODE || process.env.HARNESS_NODE || process.execPath
  const command = [join(program, 'packages/runtime/hep-business-runtime/adapter', `managed-instance-${operation}.mts`), '--repo', dataRoot, ...args]
  try {
    return await execFile(executable, command, {
      cwd: assetRoot,
      env: { ...withoutPlatformInjectedModelCredential(), ...modelEnvironment, HARNESS_ASSET_ROOT: dataRoot, HARNESS_PROGRAM_ROOT: program },
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      signal,
    })
  } catch (error) {
    const failed = error as NodeJS.ErrnoException & { stdout?: string, stderr?: string }
    const removeValues = (text: string) => Object.values(modelEnvironment).filter(value => value.length >= 4)
      .reduce((value, secret) => value.replaceAll(secret, '<redacted>'), text)
    const message = failed.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? '实例命令输出超过读取上限，请检查实例响应规模。'
      : failed.stderr || failed.message
    let diagnostic: Record<string, unknown> | undefined
    try {
      const line = message.split('\n').find(line => line.startsWith('dsh-dev failed: {'))
      const parsed = line && JSON.parse(removeValues(line.slice('dsh-dev failed: '.length)))
      if (['candidate_assets_invalid', 'provider_binding_rolled_back', 'provider_binding_recovery_required'].includes(parsed?.code)) diagnostic = parsed
    } catch {   }
    throw Object.assign(new Error(bounded(removeValues(message))), {
      code: diagnostic?.code ?? failed.code,
      ...(diagnostic ? { diagnostic } : {}),
      stdout: bounded(removeValues(failed.stdout || '')),
      stderr: bounded(removeValues(failed.stderr || '')),
    })
  }
}

export function parseCommandOutput(stdout: string, stderr: string) {
  const stdout_objects = parseJsonObjects(redact(stdout))
  const stderr_objects = parseJsonObjects(redact(stderr))
  const json_objects = [...stdout_objects, ...stderr_objects]
  return {
    json_objects,
    value: stdout_objects.at(-1) ?? stderr_objects.at(-1) ?? {},
    stdout: bounded(stdout),
    stderr: bounded(stderr),
  }
}
