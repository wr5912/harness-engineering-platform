import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { allocatePublicationScratch } from '@harness-engineering-platform/hep-context/migration-file'
import { redactText } from '@harness-engineering-platform/hep-context/redaction'

type Source = { name: string; content: string }
const execute = promisify(execFile)

export function compositionTestFiles(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length < 1 || value.length > 12
    || value.some(name => typeof name !== 'string' || !/^test_[a-z][a-z0-9_]{0,70}\.py$/u.test(name))
    || new Set(value).size !== value.length) {
    throw new Error('请选择本任务暂存中的 test_*.py 文件，最多 12 个且不能重复')
  }
  return value
}

function stageFiles(directory: string, name: string, files: Source[]) {
  const target = join(directory, name)
  mkdirSync(target, { mode: 0o700 })
  for (const file of files) {
    if (!/^(?:flow\.json|[A-Za-z_][A-Za-z0-9_]*\.py)$/u.test(file.name)) throw new Error('隔离测试文件名无效')
    writeFileSync(join(target, file.name), file.content, { mode: 0o600, flag: 'wx' })
  }
}

async function runPython(directory: string, signal: AbortSignal) {
  const running = execute('/usr/bin/bwrap', [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--proc', '/proc', '--dev', '/dev',
    '--ro-bind', '/usr/bin/python3', '/usr/bin/python3', '--ro-bind', '/usr/lib', '/usr/lib',
    '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64', '--ro-bind', directory, '/case',
    '--dir', '/work', '--tmpfs', '/work/.tmp', '--setenv', 'TMPDIR', '/work/.tmp', '--chdir', '/work', '--',
    '/usr/bin/python3', '-I', '-B', '-c',
    'import sys, unittest; sys.path.insert(0, "/case/source"); unittest.main(module=None, argv=["unittest", "discover", "-s", "/case/tests", "-v"])',
  ], { encoding: 'utf8', signal, killSignal: 'SIGKILL', timeout: 15_000, maxBuffer: 64 * 1024, env: { LANG: 'C.UTF-8' } })
  const closed = new Promise<void>(resolve => { running.child.once('close', () => resolve()) })
  try { return await running }
  catch (error) {
    signal.throwIfAborted()
    const result = error as { code?: string | number; killed?: boolean; stdout?: string; stderr?: string }
    if (typeof result.code === 'number' && !result.killed) {
      const output = redactText(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)
      throw new Error(`隔离 Python 测试未通过\n${output.trim().slice(-5000)}`)
    }
    if (result.killed) throw new Error('隔离 Python 测试超过运行时间')
    throw new Error(`无法完成隔离 Python 测试：${result.code ?? 'spawn-error'}`)
  } finally { await closed }
}

export async function runCompositionSourceTests(assetRoot: string, sources: Source[], tests: Source[], signal: AbortSignal) {
  signal.throwIfAborted()
  const scratch = allocatePublicationScratch(assetRoot)
  try {
    stageFiles(scratch.path, 'source', sources)
    stageFiles(scratch.path, 'tests', tests)
    signal.throwIfAborted()
    const result = await runPython(scratch.path, signal)
    signal.throwIfAborted()
    const output = redactText(`${result.stdout}\n${result.stderr}`)
    const count = /\bRan ([1-9]\d*) tests? in\b/u.exec(result.stderr)?.[1]
    if (!count) throw new Error('选定文件没有可核对的 unittest 用例')
    return { runner: 'bwrap', count: Number(count), output }
  } finally { scratch.close() }
}
