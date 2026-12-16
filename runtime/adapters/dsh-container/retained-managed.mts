import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, posix, resolve } from 'node:path'
import type { AssetFile } from './instance-assets.ts'

interface Request {
  repository: string
  agentId: string
  name: string
  commit: string
  files: AssetFile[]
  destination?: string
}

// 保持与 instance-assets.ts 的 observer 忽略口径一致；此分支拒绝而非物化未核验文件。
const excluded = /^(?:\.git|\.cache|__pycache__|sessions?|cache|attachments?|runs|evaluation\.md|(?:notes?|remarks?|备注)(?:\.md|\.txt)?|node_modules)$/i
const gitMetadata = new Set(['.gitignore', '.gitattributes', '.gitmodules'])
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function pathParts(path: string) {
  const parts = path.split('/')
  if (/[\\\0]/.test(path) || parts.some(part => !part || part === '.' || part === '..')) throw new Error('资产路径不是规范路径')
  return parts
}

function checkedPath(path: string, directory = false) {
  if (pathParts(path).some((part, index, parts) => excluded.test(part)
    || (part.startsWith('.') && (directory || index !== parts.length - 1 || !gitMetadata.has(part))))) {
    throw new Error('保留目录包含隐藏、observer 排除或 node_modules 路径')
  }
}

function gitReader(repository: string) {
  // 不继承 Git 仓库/对象路径覆盖；旧版 Git 即使尝试按需取对象，也没有可用传输协议。
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' }
  return (args: string[], input?: string) => {
    const result = spawnSync('git', ['--no-optional-locks', '--no-replace-objects', ...args], {
      cwd: repository, env, input, maxBuffer: 256 * 1024 * 1024,
    })
    if (result.status !== 0) throw new Error(`无法从指定仓库离线读取 Git ${args[0]}`)
    return result.stdout
  }
}

function treeEntries(bytes: Buffer) {
  // 清单使用 UTF-8；拒绝非法字节，而不把不同的路径折叠成同一个替换字符。
  const rows = utf8.decode(bytes).split('\0')
  if (rows.pop() !== '') throw new Error('Git 目录清单不完整')
  return rows.map(row => {
    const entry = /^([0-7]{6}) (tree|blob|commit) ([a-f0-9]{40})\t(.+)$/s.exec(row)
    if (!entry) throw new Error('Git 目录条目无效')
    const [, mode, type, oid, path] = entry
    if (!(mode === '040000' && type === 'tree') && !((mode === '100644' || mode === '100755') && type === 'blob')) {
      throw new Error('保留目录不支持符号链接、子模块或其他非普通文件')
    }
    return { type, oid, path, mode }
  })
}

export function retainedManaged(input: Request) {
  const { repository, agentId, name, files, destination } = input ?? {}
  if (typeof repository !== 'string' || !repository || repository.includes('\0') || typeof agentId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(agentId)
    || typeof name !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) || excluded.test(name) || !Array.isArray(files)) {
    throw new Error('保留目录的仓库、智能体、目录名称或文件清单无效')
  }
  if (typeof input.commit !== 'string' || !/^[a-f0-9]{40}$/i.test(input.commit)) throw new Error('需要完整的 40 位 Git commit')
  const commit = input.commit.toLowerCase()
  if (destination !== undefined && (typeof destination !== 'string' || !isAbsolute(destination)
    || destination !== resolve(destination) || destination.includes('\0'))) throw new Error('临时目标必须为规范的绝对路径')

  const prefix = `/opt/dsh-managed/${name}/`, expected = new Map<string, string>(), parents = new Set<string>()
  for (const file of files) {
    if (typeof file?.path !== 'string' || !file.path.startsWith('/') || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error('applied 文件清单条目无效')
    }
    pathParts(file.path.slice(1))
    if (!file.path.startsWith(prefix)) continue
    const path = file.path.slice(prefix.length)
    checkedPath(path)
    if (expected.has(path)) throw new Error('applied 文件清单包含重复路径')
    expected.set(path, file.sha256)
    for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) parents.add(dir)
  }
  if (!expected.size) throw new Error('applied 文件清单缺少保留目录文件')

  const git = gitReader(repository)
  if (git(['rev-parse', '--is-inside-work-tree', '--show-prefix']).toString() !== 'true\n\n') throw new Error('需要业务 Git 工作树根目录')
  if (git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], `${commit}\n`).toString() !== `${commit} commit\n`) {
    throw new Error('指定 SHA 不是本地 Git commit 对象')
  }
  const source = `agents/${agentId}/dsh/managed/${name}`
  const roots = treeEntries(git(['ls-tree', '-z', '--full-tree', commit, '--', source]))
  if (roots.length !== 1 || roots[0].type !== 'tree' || roots[0].path !== source) throw new Error('固定 Git commit 缺少保留目录')
  const entries = treeEntries(git(['ls-tree', '-rtz', '--full-tree', roots[0].oid]))
  const seen = new Set<string>()
  let fileCount = 0
  for (const { path, type } of entries) {
    checkedPath(path, type === 'tree')
    if (seen.has(path)) throw new Error('Git 目录包含重复路径')
    seen.add(path)
    if (!(type === 'tree' ? parents : expected).has(path)) throw new Error('Git 目录包含 applied 清单之外的条目')
    if (type === 'blob') fileCount++
  }
  if (fileCount !== expected.size) throw new Error('Git 目录缺少 applied 清单文件')

  const objects = [roots[0], ...entries]
  const payload = git(['cat-file', '--batch'], objects.map(({ oid }) => `${oid}\n`).join(''))
  const verified = new Map<string, Buffer>()
  let offset = 0
  for (const { oid, path, type } of objects) {
    const newline = payload.indexOf(10, offset)
    const header = newline < 0 ? null : /^([a-f0-9]{40}) (tree|blob) (\d+)$/.exec(payload.toString('ascii', offset, newline))
    if (!header || header[1] !== oid || header[2] !== type) throw new Error('Git 目录对象缺失或类型不一致')
    const length = Number(header[3]), end = newline + 1 + length
    if (!Number.isSafeInteger(length) || payload[end] !== 10) throw new Error('Git 对象读取不完整')
    if (type === 'blob') {
      const bytes = payload.subarray(newline + 1, end)
      if (createHash('sha256').update(bytes).digest('hex') !== expected.get(path)) throw new Error('Git 文件 SHA-256 与 applied 清单不一致')
      verified.set(path, bytes)
    }
    offset = end + 1
  }
  if (offset !== payload.length) throw new Error('Git 对象输出不完整')

  if (destination !== undefined) {
    // 目标的私有父目录由调用方保证；只创建不存在的目录和新文件，不覆盖或清理。
    const mkdir = (path: string) => { mkdirSync(path, { mode: 0o755 }); chmodSync(path, 0o755) }
    mkdir(destination)
    for (const { path, type, mode } of entries) {
      const output = join(destination, path)
      if (type === 'tree') mkdir(output)
      else {
        const permissions = mode === '100755' ? 0o555 : 0o444
        writeFileSync(output, verified.get(path)!, { flag: 'wx', mode: permissions })
        chmodSync(output, permissions)
      }
    }
  }
  return { directory: name, commit, fileCount }
}

if (import.meta.main) try {
  let input: Request
  try { input = JSON.parse(readFileSync(0, 'utf8')) } catch { throw new Error('保留目录输入须为有效 JSON') }
  process.stdout.write(JSON.stringify(retainedManaged(input)) + '\n')
} catch (error) {
  process.stderr.write(`保留目录核对失败：${(error as Error).message}\n`)
  process.exitCode = 1
}
