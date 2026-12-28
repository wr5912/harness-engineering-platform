import { join } from 'node:path'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'

const runtime = process.env.HEP_DSH || process.env.HARNESS_DSH_ENTRY

export async function mountNativeSessionStorage(ctx, root) {
  const [storage, json, domain, sessionData, sessionStore, projections, persistence] = await Promise.all([
    'dsh-storage', 'dsh-storage-json', 'dsh-storage-domain', 'dsh-session-data-persisted',
    'dsh-session-store', 'dsh-session-projection', 'dsh-session-persistence-jsonl',
  ].map(name => runtimeModule(`@deepseek-ai/${name}`, runtime)))
  await ctx.plugin(storage.default)
  await ctx.plugin(json, { root: join(root, 'storage') })
  await ctx.plugin(domain, { backend: 'json' })
  await ctx.plugin(sessionData.default)
  await ctx.plugin(sessionStore.SessionStore)
  await ctx.plugin(projections.default)
  await ctx.plugin(persistence, { root: join(root, 'sessions'), compression: 'none' })
}

export async function createLiveSession(ctx, id, cwd) {
  const data = await ctx.sessionData.create(id, { cwd })
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  ctx.effect(() => async () => {
    try { await ctx.sessions.flush(session) }
    finally { detach(); await data.close() }
  })
  return session
}
