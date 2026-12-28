import { execFile as execFileCallback } from 'node:child_process'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { bounded } from './commands.ts'
import { assertName, optionalBoolean, payloadObject } from './request.ts'

const execFile = promisify(execFileCallback)

function runtimeImageArch(value: unknown) {
  const arch = value === undefined ? (process.arch === 'arm64' ? 'arm64' : 'amd64') : value
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('arch 只能是 amd64 或 arm64')
  return arch
}

function runtimeImageText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 必须是非空字符串`)
  return value
}

function appendRuntimeImageArguments(args: string[], endpoint: string, input: Record<string, unknown>) {
  if (['inspect', 'validate', 'register', 'select'].includes(endpoint)) args.push('--image', runtimeImageText(input.image, 'image'))
  if (endpoint === 'import') args.push('--archive', resolve(runtimeImageText(input.archive, 'archive')))
  if (['import', 'validate', 'select'].includes(endpoint) && input.evidence !== undefined) args.push('--evidence', resolve(runtimeImageText(input.evidence, 'evidence')))
  if (endpoint === 'register' && input.evidence !== undefined) args.push('--evidence', runtimeImageText(input.evidence, 'evidence'))
  if (endpoint === 'usage') args.push('--image-id', runtimeImageText(input.image_id, 'image_id'))
  appendInstanceImageArguments(args, endpoint, input)
  if (endpoint === 'prune') appendPruneArguments(args, input)
}

function appendInstanceImageArguments(args: string[], endpoint: string, input: Record<string, unknown>) {
  if (endpoint === 'update-instance') {
    args.push('--instance', assertName(input.instance), '--image-id', runtimeImageText(input.image_id, 'image_id'),
      '--image-tag', runtimeImageText(input.image_tag ?? input.image_id, 'image_tag'))
    if (input.fingerprint) args.push('--fingerprint', runtimeImageText(input.fingerprint, 'fingerprint'))
    if (optionalBoolean(input.dry_run, 'dry_run')) args.push('--dry-run')
  }
  if (endpoint === 'rollback') args.push('--instance', assertName(input.instance))
}

function appendPruneArguments(args: string[], input: Record<string, unknown>) {
  if (optionalBoolean(input.dry_run, 'dry_run') !== false) args.push('--dry-run')
  if (input.image_ids !== undefined) {
    if (!Array.isArray(input.image_ids) || input.image_ids.some(id => typeof id !== 'string')) throw new Error('image_ids 必须是镜像 ID 数组')
    args.push('--image-ids-json', JSON.stringify(input.image_ids))
  }
}

export async function runtimeImageAction(assetRoot: string, endpoint: string, payload: unknown, signal: AbortSignal) {
  const input = payloadObject(payload)
  const environment = input.environment === undefined ? 'lab' : runtimeImageText(input.environment, 'environment')
  const arch = runtimeImageArch(input.arch), program = resolve(programRoot())
  const known = ['readiness', 'list', 'inspect', 'validate', 'register', 'import', 'select', 'usage', 'prune', 'update-instance', 'rollback']
  if (!known.includes(endpoint)) throw new Error('未知 Runtime 镜像操作')
  const args = [join(program, 'packages/tooling/hep-deploy/cli.mts'), `runtime-image-${endpoint}`, '--data-root', resolve(assetRoot)]
  if (!['readiness', 'usage'].includes(endpoint)) args.push('--environment', environment)
  if (!['usage', 'prune'].includes(endpoint)) args.push('--program-root', program)
  if (!['readiness', 'usage', 'prune', 'rollback'].includes(endpoint)) args.push('--arch', arch)
  appendRuntimeImageArguments(args, endpoint, input)
  signal.throwIfAborted()
  try {
    const result = await execFile(process.env.HEP_NODE || process.env.HARNESS_NODE || process.execPath, args, {
      cwd: program, env: { ...process.env, HEP_NODE: process.env.HEP_NODE || process.execPath },
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
      ...(['readiness', 'list', 'inspect', 'usage'].includes(endpoint) ? { signal } : {}),
    })
    return JSON.parse(result.stdout)
  } catch (error) {
    const failed = error as Error & { stderr?: string; code?: string | number }
    throw new Error(bounded(failed.stderr || `Runtime 镜像命令失败（${failed.code ?? 'unknown'}）：${failed.message}`))
  }
}
