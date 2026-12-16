import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { profileFileStat, readProfileFile, sameProfileFile } from '@harness-engineering-platform/hep-context/profile-files'
import { parseStrictJson } from '@harness-engineering-platform/hep-context/strict-json'
import { validateConfiguration } from '@harness-engineering-platform/hep-mcp/client-configuration'
import { decode } from '@harness-engineering-platform/hep-mcp/configuration-codec'
import { COMPOSITION_SERVICE_ID } from '@harness-engineering-platform/hep-mcp/connections'
import * as openapi from '@harness-engineering-platform/hep-mcp/openapi-manager'
import { createSdkPublishedReadFromConfiguration } from '@harness-engineering-platform/hep-mcp/sdk-published-read'
import type { StandaloneSdkPublication } from './standalone-sdk-authority.mts'
import { openSignedPublication } from './standalone-sdk-signed-publication.mts'

const maximumPublicationBytes = 2n * 1024n * 1024n

function readPrivatePublication(file: string) {
  const found = profileFileStat(file)
  const invalid = '独立 SDK 发布组配置必须由宿主以 0600 保存为单链接普通文件'
  if (!found?.isFile() || found.size < 1n || found.size > maximumPublicationBytes || realpathSync(file) !== file
    || found.uid !== BigInt(process.geteuid?.() ?? -1) || found.nlink !== 1n || (found.mode & 0o7777n) !== 0o600n) throw new Error(invalid)
  const saved = readProfileFile(file)
  if (!saved || !sameProfileFile(saved.info, found) || BigInt(saved.bytes.length) !== found.size
    || !sameProfileFile(profileFileStat(file), found)) throw new Error(invalid)
  return saved
}

function pinPublicationFiles(assetRoot: string, lifetime: AbortSignal) {
  const files = new Map<string, ReturnType<typeof readPrivatePublication>['info']>()
  return {
    read(relativeFile: string) {
      const file = join(assetRoot, 'config', relativeFile)
      const saved = readPrivatePublication(file)
      files.set(file, saved.info)
      return parseStrictJson(saved.bytes.toString('utf8'), relativeFile)
    },
    assertCurrent() {
      lifetime.throwIfAborted()
      for (const [file, identity] of files) {
        if (!sameProfileFile(profileFileStat(file), identity) || realpathSync(file) !== file) throw new Error('独立 SDK 的本次发布目录已变化')
      }
    },
  }
}

export type StandalonePublicationFiles = ReturnType<typeof pinPublicationFiles>

export function openStandaloneSdkPublication(assetRoot: string, groupIds: readonly string[],
  lifetime: AbortSignal, workspaceId?: string): StandaloneSdkPublication {
  lifetime.throwIfAborted()
  const files = pinPublicationFiles(assetRoot, lifetime)
  const decoded = decode(files.read('mcp-manager.json'))
  const groups = groupIds.map(id => {
    const matches = decoded.groups.filter(group => group.id === id)
    const [group] = matches
    if (matches.length !== 1 || !group?.members.length || group.members.some(member =>
      !member.names?.length || member.resourceUris?.length || member.resourceTemplates?.length)) {
      throw new Error('独立 SDK 缺少仅发布已命名工具的组：' + id)
    }
    return group
  })
  const sources = new Set(groups.flatMap(group => group.members.map(member => member.serverId)))
  const servers = decoded.servers.filter(server => sources.has(server.id))
  const hasCompositions = sources.has(COMPOSITION_SERVICE_ID)
  if (decoded.servers.some(server => server.id === COMPOSITION_SERVICE_ID)) throw new Error('独立 SDK 的组合连接必须由本机签发目录生成')
  if (hasCompositions && !workspaceId) throw new Error('独立 SDK 签发组合需要工作区身份')
  const signed = hasCompositions && workspaceId ? openSignedPublication(assetRoot, workspaceId, decoded.servers, files) : undefined
  if (signed) servers.push(signed.published)
  const configuration = { servers, groups, sharedToken: '' }
  validateConfiguration(configuration, openapi)
  return createSdkPublishedReadFromConfiguration({
    openapi, platformClient: signed?.client,
    readConfiguration() {
      files.assertCurrent()
      return configuration
    },
  }, lifetime)
}
