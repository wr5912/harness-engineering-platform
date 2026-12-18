import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { SdkPublishedCompositionAccess } from '@harness-engineering-platform/hep-business-control/contract'
import { configureBusinessControlStateRoot } from '@harness-engineering-platform/hep-business-control/runtime-control'
import type { PublishedCompositionReadBinding } from '../contracts/connections.ts'
import type { SdkSignedCompositionHost } from './composition-handler.ts'
import { createPublishedCompositionClient } from './composition-protocol.ts'
import type { McpRegistry } from './executor.ts'
import { createManagedMcpHandler } from './managed-composition.ts'

type StandaloneSignedComposition = Omit<SdkSignedCompositionHost, 'scratchRoot'> & {
  assetRoot: string
  stateRoot: string
  servers(): unknown[]
  contracts: Required<NonNullable<McpRegistry['contracts']>>
}

function within(root: string, child: string) {
  const displacement = relative(root, child)
  return child === resolve(child) && !!displacement && !isAbsolute(displacement)
    && displacement !== '..' && !displacement.startsWith('..' + sep)
}

function assertPhysical(path: string, kind: 'file' | 'directory', missing = false) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info && missing) return
  if (!info || realpathSync(path) !== path || (kind === 'file' ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) {
    throw new Error('独立 SDK 签发组合的清单或状态路径必须是实体文件或目录')
  }
}

export function createStandaloneSignedCompositionClient(options: StandaloneSignedComposition) {
  const { assetRoot, stateRoot, workspaceId, executionsDirectory, compositionsFile, servers, contracts } = options
  if (assetRoot !== resolve(assetRoot) || !/^workspace-[a-zA-Z0-9-]{1,246}$/.test(workspaceId)
    || ![stateRoot, executionsDirectory, compositionsFile].every(path => within(assetRoot, path))) {
    throw new Error('独立 SDK 签发组合须显式使用独立工作区及其内部清单和状态路径')
  }
  if (typeof contracts?.status !== 'function' || typeof contracts?.catalogs !== 'function') {
    throw new Error('独立 SDK 签发组合缺少已接受的叶合同读取入口')
  }
  assertPhysical(assetRoot, 'directory')
  assertPhysical(stateRoot, 'directory')
  assertPhysical(resolve(stateRoot, 'state.json'), 'file', true)
  assertPhysical(compositionsFile, 'file')
  assertPhysical(executionsDirectory, 'directory', true)
  configureBusinessControlStateRoot(assetRoot, stateRoot)
  const handler = createManagedMcpHandler(assetRoot, servers, { contracts, sdkSignedOnly: { workspaceId, executionsDirectory, compositionsFile, scratchRoot: stateRoot } })
  const client = createPublishedCompositionClient(assetRoot, handler)
  return {
    supportsSdkSignedRead: true as const,
    async listSignedReadTools(bindings: ReadonlyMap<string, PublishedCompositionReadBinding>, signal?: AbortSignal,
      scope?: SdkPublishedCompositionAccess['scope']) {
      if (!scope?.agentId || !scope.instanceId) throw new Error('独立 SDK 签发工具列表缺少机器作用域')
      assertPhysical(compositionsFile, 'file')
      return client.listSignedReadTools(bindings, signal, scope)
    },
    async callSignedReadTool(name: string, args: Record<string, unknown>, binding: PublishedCompositionReadBinding, recheck: () => Promise<void>,
      signal?: AbortSignal, machine?: SdkPublishedCompositionAccess) {
      if (!machine?.scope.agentId || !machine.scope.instanceId || typeof machine.authorizeLeaf !== 'function') {
        throw new Error('独立 SDK 签发组合缺少机器逐叶授权')
      }
      const checkCurrent = () => {
        assertPhysical(compositionsFile, 'file')
        return recheck()
      }
      assertPhysical(compositionsFile, 'file')
      return client.callSignedReadTool(name, args, binding, checkCurrent, signal, machine)
    },
  }
}
