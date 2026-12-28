import type { Context, Service } from '@deepseek-ai/cordis'
import type { ExecHostHandle } from '@deepseek-ai/dsh-exec-host'
import { FsError, type FsTarget } from '@deepseek-ai/dsh-fs'
import { ExecHostFiles } from '@deepseek-ai/dsh-fs-exec-host'
import { isAbsolute, relative, resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { managementExecutionTransport, type managementWorkspaceSandbox } from './management-execution.ts'

type Sandbox = Awaited<ReturnType<typeof managementWorkspaceSandbox>>
type NativeFiles = ReturnType<ExecHostFiles['files']>
type ScopedFilesystem = Omit<Context['fs'], keyof Service>
const chunkBytes = 256 * 1024

function contentReads(registry: Context['execHosts'], handle: ExecHostHandle, native: NativeFiles,
  pathOf: (target: FsTarget) => string, stat: ScopedFilesystem['stat']) {
  const readWindow = registry.define<{ path: string; offset: number; length: number }, Uint8Array>(async (request, env) => {
    const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = env.fs.constants
    const file = await env.fs.open(request.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    try {
      if (!(await file.stat()).isFile()) throw new Error('预览需要常规文件')
      const bytes = new Uint8Array(request.length)
      let count = 0
      while (count < bytes.length) {
        env.signal.throwIfAborted()
        const { bytesRead } = await file.read(bytes, count, bytes.length - count, request.offset + count)
        if (!bytesRead) break
        count += bytesRead
      }
      return bytes.subarray(0, count)
    } finally { await file.close() }
  }, { result: z.instanceof(Uint8Array) })

  async function readByteRange(target: FsTarget, { offset, length }: { offset: number; length: number }, signal?: AbortSignal) {
    const path = pathOf(target)
    try {
      return await readWindow(handle, { path, offset, length }, { signal: signal ?? new AbortController().signal })
    } catch (error) {
      if (signal?.aborted) throw new FsError('文件读取已取消', 'FS_ABORTED', { cause: error })
      throw new FsError('无法读取管理工作区的文件', 'FS_IO_ERROR', { cause: error })
    }
  }

  return {
    readText(target, signal) { pathOf(target); return native.readText(target, signal) },
    async streamText(target, signal) {
      pathOf(target)
      return (async function* () {
        const decoder = new TextDecoder('utf-8', { fatal: true })
        for (let offset = 0; ; offset += chunkBytes) {
          const bytes = await readByteRange(target, { offset, length: chunkBytes }, signal)
          const more = bytes.byteLength === chunkBytes
          try { yield decoder.decode(bytes, { stream: more }) }
          catch (error) { throw new FsError('文件内容不是 UTF-8 文本', 'FS_NOT_TEXT', { cause: error }) }
          if (!more) return
        }
      })()
    },
    async readBytes(target, signal, maxBytes) {
      const initial = await stat(target, signal)
      const size = initial?.size
      if (size === undefined || size <= chunkBytes) return native.readBytes(target, signal, Math.min(maxBytes, chunkBytes))
      if (size > maxBytes) throw new FsError('文件超过预览字节上限', 'FS_TOO_LARGE')
      const data = new Uint8Array(size)
      for (let offset = 0; offset < size; offset += chunkBytes) {
        const length = Math.min(chunkBytes, size - offset)
        const bytes = await readByteRange(target, { offset, length }, signal)
        if (bytes.byteLength !== length) throw new FsError('文件在读取过程中发生变化', 'FS_IO_ERROR')
        data.set(bytes, offset)
      }
      if ((await stat(target, signal))?.version !== initial?.version) throw new FsError('文件在读取过程中发生变化', 'FS_IO_ERROR')
      return data
    },
    readByteRange,
  } satisfies Pick<ScopedFilesystem, 'readText' | 'streamText' | 'readBytes' | 'readByteRange'>
}

export function bindWorkspaceFilesystem(ctx: Context, sandbox: Sandbox) {
  const registry = ctx.execHosts
  const handle = registry.handle('hep-browser-workspace')
  ctx.effect(() => registry.register({ handle, displayName: '管理工作区' }, managementExecutionTransport(sandbox.files())))
  const native = new ExecHostFiles(registry).files(handle)
  function checked(path: string) {
    if (!sandbox.pathAllowed(path)) throw new FsError('文件不在授权的管理工作区内', 'FS_SANDBOX_DENIED')
    return path
  }
  const pathOf = (target: FsTarget) => checked(native.processPath(target))
  const stat = (target: FsTarget, signal?: AbortSignal) => { pathOf(target); return native.stat(target, signal) }
  const denyMutation = async () => { throw new FsError('原生预览服务为只读', 'FS_SANDBOX_DENIED') }

  const fs: ScopedFilesystem = {
    ...contentReads(registry, handle, native, pathOf, stat),
    sandboxMode: 'read-only',
    async resolve(path, options) {
      checked(resolve(options?.cwd ?? sandbox.root, path))
      const target = await native.resolve(path, { ...options, cwd: options?.cwd ?? sandbox.root })
      pathOf(target)
      return target
    },
    processPath: pathOf,
    processPathFromHostPath: () => undefined,
    fileUrl: target => pathToFileURL(pathOf(target)).href,
    contains(parent, child) {
      const path = relative(pathOf(parent), pathOf(child))
      return path !== '..' && !path.startsWith('../') && !isAbsolute(path)
    },
    stat,
    lstat(path, options, signal) {
      checked(resolve(options?.cwd ?? sandbox.root, path))
      return native.lstat(path, { cwd: options?.cwd ?? sandbox.root }, signal)
    },
    async listDir(target, signal) {
      pathOf(target)
      return (await native.listDir(target, signal)).filter(entry => sandbox.pathAllowed(native.processPath(entry.target)))
    },
    async watch(target, changed, signal) {
      let version = (await stat(target, signal))?.version
      const lifetime = new AbortController()
      const active = AbortSignal.any([signal, lifetime.signal])
      const polling = (async () => {
        while (!active.aborted) {
          await setTimeout(1000, undefined, { signal: active, ref: false })
          const current = (await stat(target, active))?.version
          if (current !== version) { version = current; changed() }
        }
      })().catch(error => { if (!active.aborted) changed(error) })
      return async () => { lifetime.abort(); await polling }
    },
    writeText: denyMutation, writeBytes: denyMutation, editText: denyMutation, patchText: denyMutation,
    deleteFile: denyMutation, moveFile: denyMutation,
  }
  ctx.provide('fs', fs)
}
