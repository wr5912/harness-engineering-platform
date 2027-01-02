import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { resolveWorkspaceLocation } from '../../host/hep-context/contracts/paths.ts'
import { redactText } from '../../host/hep-context/contracts/redaction.ts'
import { acquireManagedInstanceLock } from '../../runtime/hep-business-runtime/adapter/managed-instance-host-lock.mts'

type RuntimeReference = { id: string; tag: string }
type RuntimeDocker = (args: string[]) => string | Promise<string>

export const referenceTagPrefix = 'hep-runtime-reference:'
export const referencePrefix = (dataRoot: string) => {
  const workspace = createHash('sha256').update(resolveWorkspaceLocation(dataRoot)).digest('hex').slice(0, 20)
  return referenceTagPrefix + workspace + '-'
}

const execute = promisify(execFile)
export const dockerReferenceOperation = (...args: string[]) => execute('docker', ['image', ...args], { timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })
const runDocker: RuntimeDocker = async args => (await dockerReferenceOperation(...args)).stdout
export const holdRuntimeImageReference = (prefix: string, id: string) => dockerReferenceOperation('tag', id, prefix + id.slice(7))

export function dockerReferenceError(error: unknown) {
  const failure = error as { stderr?: string; message?: string }
  return redactText(failure.stderr?.trim() || failure.message || 'Docker 未返回具体原因').slice(-400)
}

export async function withRuntimeImageLock<T>(action: () => Promise<T>, signal = new AbortController().signal): Promise<T> {
  const release = await acquireManagedInstanceLock(120_000, signal)
  try { return await action() }
  finally { release() }
}

async function readReferences(prefix: string, docker: RuntimeDocker) {
  const entries = await docker(['ls', '--all', '--no-trunc', '--filter', `reference=${prefix}*`, '--format', '{{json .}}'])
  return entries.split(/\r?\n/).filter(Boolean).flatMap(line => {
    const row = JSON.parse(line) as { Repository?: string; Tag?: string; ID?: string }
    const tag = `${row.Repository}:${row.Tag}`
    if (!tag.startsWith(prefix)) return []
    const id = `sha256:${tag.slice(prefix.length)}`
    if (!/^sha256:[a-f0-9]{64}$/.test(id) || id !== row.ID) throw Error('Docker 工作区引用与镜像 ID 不一致')
    return [{ id, tag }]
  })
}

async function releaseReference({ id, tag }: RuntimeReference, docker: RuntimeDocker) {
  // 退出工作区只解除所有权引用。共享镜像继续由 Runtime 回收入口核对后处理。
  await docker(['tag', id, `hep-runtime-cache:${id.slice(7)}`])
  if ((await docker(['inspect', tag, '--format', '{{.Id}}'])).trim() !== id) throw Error('镜像引用归属已变化')
  await docker(['rm', tag])
}

export async function maintainStaleRuntimeReferences(prefix: string, protectedIds: Set<string>, warnings: string[]) {
  let refs: RuntimeReference[]
  try { refs = await readReferences(prefix, runDocker) }
  catch (error) { warnings.push(`Docker 镜像引用目录不可读：${dockerReferenceError(error)}`); return }
  for (const ref of refs.filter(({ id }) => !protectedIds.has(id))) {
    try { await releaseReference(ref, runDocker) }
    catch { warnings.push(`工作区旧引用尚未解除：${ref.tag}`) }
  }
}

/** 调用方须先确认私有工作区身份及运行资源已经退役。 */
export async function retireWorkspaceRuntimeImageReferences(dataRoot: string, apply: boolean, docker = runDocker) {
  const prefix = referencePrefix(dataRoot)
  if (!apply) return readReferences(prefix, docker)
  return withRuntimeImageLock(async () => {
    const refs = await readReferences(prefix, docker)
    for (const ref of refs) {
      try { await releaseReference(ref, docker) }
      catch (error) { throw Error(`工作区旧引用尚未解除：${ref.tag}；${dockerReferenceError(error)}`) }
    }
    return refs
  })
}
