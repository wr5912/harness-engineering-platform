import type { Context } from '@deepseek-ai/cordis'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { assistantWorkspaceScope, managerWorkspaceRoot, programRoot, workspaceConfigPath, workspaceIdentity } from '../contracts/workspace.ts'
import { managerHome } from '../contracts/manager-home.ts'
import { readDshSourceLock } from '../contracts/source-lock.ts'
import { registerManagerTaskPrune } from './manager-task-prune.ts'

export const name = 'hep-context'

declare module '@deepseek-ai/cordis' {
  interface Context { platformContext: ReturnType<typeof createPlatformContext> }
}

export function createPlatformContext(assetRoot: string) {
  if (!isAbsolute(assetRoot)) throw new Error('平台数据根必须使用启动时确定的绝对路径')
  const dataRoot = resolve(assetRoot)
  if (!isRealDirectory(dataRoot)) throw new Error('平台数据根必须使用真实目录')
  const workspaceId = workspaceIdentity(dataRoot).id
  const program = programRoot()

  function currentWorkspace() {
    const workspace = workspaceIdentity(dataRoot)
    if (workspace.id !== workspaceId) throw new Error('当前工作区身份与启动绑定不一致')
    return workspace
  }

  return {
    get dataRoot() { return currentWorkspace().root },
    get workspaceId() { return currentWorkspace().id },
    mcpCompositionsConfigPath() { return workspaceConfigPath(currentWorkspace().root, 'mcp-compositions.json') },
    describe() {
      return {
        workspace: currentWorkspace(),
        programRoot: program,
        dataRoot,
        managerHome: managerHome(dataRoot),
        managerWorkspaceRoot: managerWorkspaceRoot(dataRoot),
      }
    },
    resolveBusinessRoot(repositoryId = 'business-agents', expectedWorkspaceId = workspaceId) {
      if (expectedWorkspaceId !== currentWorkspace().id) throw new Error('业务来源不属于当前工作区')
      const scope = assistantWorkspaceScope(dataRoot)
      if (repositoryId !== scope.business_repository_id) throw new Error('当前工作区未登记此业务仓库')
      const root = scope.roots.business_agents
      if (!isRealDirectory(root)) {
        throw new Error('业务来源根必须使用登记的真实目录')
      }
      return root
    },
    runtimeCompatibility() {
      const { repository, commit, tree, cli_version: cliVersion } = readDshSourceLock(program)
      if (typeof repository !== 'string' || !repository
        || typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)
        || typeof tree !== 'string' || !/^[a-f0-9]{40}$/.test(tree)
        || typeof cliVersion !== 'string' || !cliVersion) {
        throw new Error('DSH 来源锁缺少仓库、提交、源码树或 CLI 版本')
      }
      return { repository, commit, tree, cliVersion }
    },
  }
}

function isRealDirectory(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true && realpathSync(path) === path
}

export function apply(ctx: Context) {
  const assetRoot = process.env.HARNESS_ASSET_ROOT
  if (!assetRoot) throw new Error('未设置 HARNESS_ASSET_ROOT')
  ctx.provide('platformContext', createPlatformContext(assetRoot))
  registerManagerTaskPrune(ctx, assetRoot)
}
