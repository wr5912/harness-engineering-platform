import { createWriteStream, statfsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { authenticatedPrimaryAdministrator } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { allocatePublicationScratch } from '@harness-engineering-platform/hep-context/migration-file'
import { PLATFORM_UPDATE_UPLOAD, type PlatformUpdateStatus } from '@harness-engineering-platform/hep-context/platform-rpc'
import { browserAuthority, sameBrowserOrigin } from './browser-origin.ts'

export type UpdateUpload = { stream: Readable; contentLength?: string }
type Peer = Parameters<ConnectionRpcHandler>[3]
type Upload = (input: UpdateUpload, peer: Peer, id?: string) => Promise<PlatformUpdateStatus>

export async function receivePlatformUpdate(program: string, input: UpdateUpload, signal: AbortSignal) {
  const temporary = allocatePublicationScratch(program)
  try {
    const { bavail, bsize } = statfsSync(temporary.path)
    // 保留独立升级引擎展开归档所需的余量。
    const budget = Math.floor(bavail * bsize / 2)
    const declared = input.contentLength === undefined ? undefined : Number(input.contentLength)
    if (declared !== undefined && (!Number.isSafeInteger(declared) || declared <= 0 || declared > budget)) {
      throw new Error('升级 ZIP 大小无效或暂存空间不足')
    }
    const path = join(temporary.path, 'platform-update.zip')
    let size = 0
    const limit = new Transform({ transform(chunk: Buffer, _encoding, done) {
      size += chunk.length
      if (size > budget) return done(new Error('升级 ZIP 超出暂存空间'))
      done(null, chunk)
    } })
    await pipeline(input.stream, limit, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal })
    if (size === 0 || declared !== undefined && size !== declared) throw new Error('升级 ZIP 上传不完整')
    return { flag: '--bundle' as const, value: path, close: temporary.close }
  } catch (error) { temporary.close(); throw error }
}

function send(res: ServerResponse, code: number, value: unknown, headers: Record<string, string> = {}) {
  if (res.destroyed) return
  res.writeHead(code, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', ...headers })
  res.end(JSON.stringify(value))
}

function uploadRequest(req: IncomingMessage) {
  const params = new URL(req.url ?? '', 'http://platform.invalid').searchParams
  const id = params.get('id') ?? undefined
  if (params.size !== (id === undefined ? 0 : 1)) throw new Error('平台更新上传参数无效')
  return { id, input: { stream: req, contentLength: req.headers['content-length'] } }
}

export function registerPlatformUpdateUpload(ctx: Context, upload: Upload, publicUrl?: string) {
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: PLATFORM_UPDATE_UPLOAD, auth: 'required',
    async handler(req, res, peer) {
      if (!peer || !authenticatedPrimaryAdministrator(peer)) return send(res, 403, { error: '平台更新需要主管理员直接登录' })
      if (req.method !== 'POST') return send(res, 405, { error: '仅接受 ZIP 上传' }, { allow: 'POST' })
      if (!sameBrowserOrigin(req, browserAuthority(ctx.webServer.protocol, req, publicUrl))) {
        return send(res, 403, { error: '平台更新只接受同源上传' })
      }
      if (req.headers['content-type'] !== 'application/zip') return send(res, 415, { error: '请选择平台更新 ZIP 文件' })
      try {
        const { input, id } = uploadRequest(req)
        return send(res, 200, await upload(input, peer, id))
      } catch (error) {
        return send(res, 400, { error: error instanceof Error ? error.message : '平台更新上传失败' })
      }
    },
  }))
}
