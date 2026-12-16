import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { collectEntries, type FileEntry } from '../../hep-context/contracts/file-entries.ts'
import { sha256File } from '../../hep-context/contracts/sha256-file.ts'
import { assertCandidatePath } from './candidate-path.ts'

export function installedHarnessSnapshot(root: string, authored: { sourcePath: string }[] = []) {
  const paths = authored.map(entry => entry.sourcePath)
  if (new Set(paths).size !== paths.length) throw new Error('安装 Harness 清单含重复路径')
  const entries = paths.length ? paths.sort((a, b) => a.localeCompare(b)).map((path): FileEntry => {
    const file = assertCandidatePath(root, path)
    return { path, type: 'file', sha256: sha256File(file), mode: lstatSync(file).mode & 0o777 }
  }) : collectEntries(root)
  return { entries, sha256: createHash('sha256').update(JSON.stringify(entries)).digest('hex') }
}

export function harnessDigest(root: string, authored?: { sourcePath: string }[]): string {
  return installedHarnessSnapshot(root, authored).sha256
}

/** 发布清单只登记随包的 Harness 文件，以便原生 HOME 活动后仍能校验其资产。 */
export function authoredHarnessFiles(root: string) {
  return collectEntries(root).map(file => {
    if (file.type !== 'file' || !file.sha256 || file.mode === undefined) throw new Error('发行 Harness 必须包含实体文件')
    return { path: 'harness/' + file.path, sourcePath: file.path, sha256: file.sha256, mode: file.mode }
  })
}
