import { closeSync, fsyncSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  appliedPlatformPath, installedWorkspaceBinding, readAppliedPlatform, validAppliedWorkspaceId, type AppliedPlatformBinding,
} from '../../../host/hep-context/contracts/applied-platform.ts'
import { writeMigrationFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { isSitePath } from '../../../host/hep-context/contracts/paths.ts'
import { splitWorkspaceForData } from '../../../host/hep-context/contracts/directory-layout.ts'

type PrepareBinding = {
  managerRoot: string
  businessRoot: string
  extensions: { id: string; output: string }[]
  generation?: string | null
}

function readConfiguration(path: string) {
  const source = readFileSync(path)
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source)) }
  catch { throw new Error(`部署配置 JSON 格式无效：${path}`) }
}

function readWorkspace(dataRoot: string): AppliedPlatformBinding['workspace'] {
  const path = join(dataRoot, 'workspace.json')
  try {
    const value = readConfiguration(path)
    if (value?.schemaVersion !== 1) console.error(`警告：工作区记录版本为 ${value?.schemaVersion ?? 'None'}，继续使用当前目录。`)
    if (!validAppliedWorkspaceId(value?.id)) throw new Error()
    return { schemaVersion: value.schemaVersion ?? null, id: value.id, legacyRoots: value.legacyRoots === undefined ? [] : value.legacyRoots }
  } catch {
    throw new Error(`无法读取工作区身份：${path}；请先准备独立数据工作区。`)
  }
}

function bindingConflict() {
  return new Error('配置在迁移期间发生修改；保留并行写入。')
}

export function publishAppliedBinding(programRoot: string, path: string, binding: AppliedPlatformBinding, original: Buffer | null) {
  const replacement = JSON.stringify(binding, null, 2) + '\n'
  try {
    writeMigrationFile(programRoot, path, replacement, 0o600, original === null, original === null ? undefined : () => {
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || !readFileSync(path).equals(original)) {
        throw bindingConflict()
      }
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw bindingConflict()
    throw error
  }
  const directory = openSync(dirname(path), 'r')
  try { fsyncSync(directory) } finally { closeSync(directory) }
}

export function writeAppliedPlatform(programRoot: string, dataRoot: string, { managerRoot, businessRoot, extensions, generation }: PrepareBinding) {
  const root = resolve(dataRoot)
  const workspace = readWorkspace(root)
  const sites = readConfiguration(join(root, 'config/sites.json'))
  const scope = readConfiguration(join(root, 'config/assistant-workspace.json'))
  const split = splitWorkspaceForData(root)
  if (!installedWorkspaceBinding(root, managerRoot, businessRoot)
    || scope?.workspaceRoot !== (split ? '../manager-workspace' : '..') || scope.defaultRepositoryId !== 'manager-workspace') {
    throw new Error('已安装平台的管理工作区和业务仓路径不符合安装清单声明的布局。')
  }
  if (!isSitePath(sites?.platform)) throw new Error('工作区 config/sites.json 的 platform 基址无效。')
  if (!isSitePath(sites.assistant)) throw new Error('工作区 config/sites.json 的 assistant 基址无效。')
  const binding: AppliedPlatformBinding = {
    schemaVersion: 1, dataRoot: root, managerWorkspaceRoot: managerRoot, businessRoot,
    ...(split && { directoryLayoutVersion: 3 }),
    platform: sites.platform, assistant: sites.assistant, workspace, assistantWorkspace: scope,
    extensions: extensions.map(({ id, output }) => ({ id, name: join(output, 'plugin.js'), disabled: false })),
    ...(generation == null ? {} : { dataExtensionGeneration: generation }),
  }
  const path = appliedPlatformPath(programRoot)
  const previous = lstatSync(path, { throwIfNoEntry: false })
  if (previous?.isSymbolicLink()) throw bindingConflict()
  const original = previous?.isFile() ? readFileSync(path) : null
  publishAppliedBinding(programRoot, path, binding, original)
  return binding
}

if (import.meta.main) {
  try {
    const [action, programRoot, dataRoot] = process.argv.slice(2)
    if (!programRoot || !dataRoot) throw new Error('使用 applied-platform-prepare.mts ACTION PROGRAM_ROOT DATA_ROOT')
    if (action === 'read') process.stdout.write(JSON.stringify(readAppliedPlatform(programRoot, dataRoot) ?? null))
    else if (action === 'write') writeAppliedPlatform(programRoot, dataRoot, JSON.parse(readFileSync(0, 'utf8')))
    else throw new Error('启动绑定仅支持 read 和 write')
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = 1
  }
}
