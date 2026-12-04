import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { digest, type AssetFile } from './instance-assets.ts'

export function managedRetentionPrefix(name: string): string {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)) throw new Error('只能保留 managed 下的一个业务插件目录')
  return `/opt/dsh-managed/${name}/`
}

function fileMap(files: AssetFile[]) {
  const result = new Map<string, string>()
  if (!Array.isArray(files) || !files.length) throw new Error('装载文件清单为空或无效')
  for (const { path, sha256 } of files) {
    if (typeof path !== 'string' || !isAbsolute(path) || result.has(path) || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error('装载文件清单存在无效或重复路径')
    }
    result.set(path, sha256)
  }
  return result
}

function assertSameFiles(actual: Map<string, string>, expected: Map<string, string>, prefix?: string) {
  const covered = (path: string) => !prefix || !path.startsWith(prefix)
  if ([...expected].some(([path, sha]) => covered(path) && actual.get(path) !== sha)
    || [...actual].some(([path]) => covered(path) && !expected.has(path))) {
    throw new Error(prefix ? '保留目录之外也有资产差异；未复启实例' : '保留目录的实体文件与已装载回执不符')
  }
}

export function retainedReloadPlan(input: any) {
  const { directory, receipt, expected, source, applied } = input
  const prefix = managedRetentionPrefix(directory)
  if (!receipt || !expected || !source || !['nonce', 'source_id', 'preset_id', 'digest', 'configuration_digest']
    .every(key => typeof receipt[key] === 'string' && receipt[key] && receipt[key] === expected[key])
    || receipt.configuration_digest !== source.configuration_digest
    || JSON.stringify(receipt.source_files) !== JSON.stringify(expected.source_files)
    || digest(expected.files) !== receipt.files_digest) throw new Error('上次已装载回执、配置与预期清单不一致；未复启实例')
  const previous = fileMap(expected.files), rawSource = fileMap(source.files), oldSource = fileMap(expected.source_files)
  assertSameFiles(fileMap(applied), previous, prefix)
  assertSameFiles(rawSource, oldSource, prefix)
  const retained = [...previous].filter(([path]) => path.startsWith(prefix))
  if (!retained.length || retained.length !== [...oldSource].filter(([path]) => path.startsWith(prefix)).length
    || retained.some(([path, sha]) => oldSource.get(path) !== sha)) throw new Error('保留目录缺少一致的原始装载记录')
  const paths = new Set([...oldSource.keys(), ...rawSource.keys()])
  return { retained_file_count: retained.length,
    deferred_paths: [...paths].filter(path => path.startsWith(prefix) && oldSource.get(path) !== rawSource.get(path)).sort() }
}

export function verifyRetainedMount(host: string, directory: string, files: AssetFile[]) {
  const prefix = managedRetentionPrefix(directory)
  if (!isAbsolute(host) || realpathSync(host) !== host) throw new Error('保留目录不是规范化的实体路径')
  const expected = new Map([...fileMap(files)].filter(([path]) => path.startsWith(prefix)))
  const actual = new Map<string, string>()
  const walk = (root: string, target: string) => {
    if (!lstatSync(root).isDirectory()) throw new Error('保留目录不是普通目录')
    for (const name of readdirSync(root)) {
      const path = join(root, name), child = target + name, stat = lstatSync(path)
      if (stat.isDirectory()) {
        if (![...expected.keys()].some(candidate => candidate.startsWith(child + '/'))) throw new Error('保留目录包含多余子目录')
        walk(path, child + '/')
      } else {
        if (!stat.isFile() || !expected.has(child)) throw new Error('保留目录包含未登记文件或非普通文件')
        actual.set(child, createHash('sha256').update(readFileSync(path)).digest('hex'))
      }
    }
  }
  if (!expected.size) throw new Error('已装载回执未登记该保留目录')
  walk(host, prefix)
  assertSameFiles(actual, expected)
  return { file_count: expected.size }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'))
    const result = process.argv[2] === 'verify' ? verifyRetainedMount(input.host, input.directory, input.files) : retainedReloadPlan(input)
    process.stdout.write(JSON.stringify(result))
  } catch (error) {
    process.stderr.write(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
