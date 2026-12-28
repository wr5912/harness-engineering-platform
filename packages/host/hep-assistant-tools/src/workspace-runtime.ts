import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@harness-engineering-platform/hep-context'
import { realpathSync } from 'node:fs'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { managementWorkspaceSandbox } from './management-execution.ts'
import { bindWorkspaceFilesystem } from './workspace-filesystem.ts'

export const name = 'hep-workspace-runtime'
export const inject = ['platformContext']

type Config = { mode: 'files' | 'terminal' | 'search' }
type Subprocess = Context['subprocess']
interface LocalProvider extends Omit<Subprocess, 'spawn' | 'spawnTerminal'> {
  spawn(spec: Parameters<Subprocess['spawn']>[0]): ReturnType<Subprocess['spawn']>
  spawnTerminal(spec: Parameters<Subprocess['spawnTerminal']>[0]): ReturnType<Subprocess['spawnTerminal']>
}

export async function apply(ctx: Context, { mode }: Config) {
  const sandbox = await managementWorkspaceSandbox(ctx.platformContext.dataRoot)
  if (mode === 'files') return bindWorkspaceFilesystem(ctx, sandbox)

  const { LocalSubprocessRuntime } = await runtimeModule<{ LocalSubprocessRuntime: new(ctx: Context) => LocalProvider }>('@deepseek-ai/dsh-subprocess-local')
  if (mode === 'search') {
    await ctx.plugin(class WorkspaceSearch extends LocalSubprocessRuntime {
      override spawn(spec: Parameters<Subprocess['spawn']>[0]) {
        const [rg, ...args] = spec.argv
        if (!rg || realpathSync(rg) !== sandbox.ripgrepHostPath) throw new Error('工作区搜索只允许锁定版本的 ripgrep')
        const launch = sandbox.search(spec.cwd, [sandbox.ripgrep, ...args])
        return super.spawn({ ...spec, cwd: sandbox.root, argv: [launch.executable, ...launch.args], env: {} })
      }
    })
    return
  }
  if (mode !== 'terminal') throw new Error('未知的管理工作区服务')
  await ctx.plugin(class WorkspaceTerminal extends LocalSubprocessRuntime {
    override async spawnTerminal(spec: Parameters<Subprocess['spawnTerminal']>[0]) {
      spec.signal?.throwIfAborted()
      const launch = sandbox.terminal(spec.cwd, spec.argv, spec.terminalType)
      function finish() {
        try { launch.complete() } catch (error) { ctx.logger.warn('终端暂存收尾失败：%s', String(error)) }
      }
      try {
        const handle = await super.spawnTerminal({ ...spec, argv: [launch.executable, ...launch.args],
          cwd: sandbox.root, shellActivity: false, env: {} })
        void handle.done.then(finish, finish)
        return handle
      } catch (error) { finish(); throw error }
    }
  })
}
