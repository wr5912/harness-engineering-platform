import { allocatePublicationScratch } from '@harness-engineering-platform/hep-context/migration-file'
import { defaultProgramRoot } from '@harness-engineering-platform/hep-context/paths'
import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, extname } from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_SCHEMA, Type, load } from 'js-yaml'
import { redactText } from '@harness-engineering-platform/hep-context/redaction'
import { dataPath } from '@harness-engineering-platform/hep-assets/asset-files'
import { AssetOperationError } from '@harness-engineering-platform/hep-assets/asset-error'

type Draft = { rel: string; content: string | Buffer | null }
const schema = DEFAULT_SCHEMA.extend(new Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: value => value }))

export async function validateAssetSyntax(changes: Draft[], signal?: AbortSignal): Promise<{ javascript: boolean }> {
  const cancelled = () => { if (signal?.aborted) throw new AssetOperationError('aborted', '草稿校验已取消') }
  cancelled()
  const drafts = changes.flatMap(change => {
    if (change.content === null) return []
    const bytes = Buffer.from(change.content)
    try { return bytes.includes(0) ? [] : [{ rel: change.rel, content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }] }
    catch { return [] }
  })
  for (const draft of drafts) {
    cancelled()
    try {
      if (['.ts', '.tsx', '.mts', '.cts'].includes(extname(draft.rel))) {
        const { default: ts } = await import('typescript')
        const result = ts.transpileModule(draft.content, { fileName: draft.rel.replace(/\.d\.(ts|mts|cts)$/, '.$1'), reportDiagnostics: true,
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
        if (result.diagnostics?.some(item => item.category === ts.DiagnosticCategory.Error)) throw new Error('syntax')
      }
      if (extname(draft.rel) === '.json') JSON.parse(draft.content)
      if (['.yaml', '.yml'].includes(extname(draft.rel))) load(draft.content, { schema })
    } catch {
      const extension = extname(draft.rel)
      const checker = extension === '.json' ? 'JSON.parse' : ['.yaml', '.yml'].includes(extension) ? 'js-yaml' : 'typescript'
      throw new AssetOperationError('invalid_request', '草稿格式无效', { path: draft.rel, checker, reason: '文本语法无效；未执行源码' })
    }
  }
  const javascript = drafts.filter(draft => ['.js', '.mjs', '.cjs'].includes(extname(draft.rel)))
  if (!javascript.length) return { javascript: false }
  const scratch = allocatePublicationScratch(defaultProgramRoot()), temporary = scratch.path
  try {
    for (const draft of javascript) {
      cancelled()
      const path = dataPath(temporary, draft.rel)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, draft.content, { mode: 0o600 })
      try {
        await promisify(execFile)(process.execPath, ['--check', path], {
          cwd: temporary, env: { ...process.env, NODE_OPTIONS: '', TMPDIR: temporary, TMP: temporary, TEMP: temporary },
          encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 20_000, signal,
        })
      } catch (error) {
        cancelled()
        const reason = (error as Error & { stderr?: string }).stderr?.match(/^(?:SyntaxError|Error)(?: \[[^\]]+\])?:[^\r\n]*/m)?.[0]
        throw new AssetOperationError('invalid_request', 'JavaScript 草稿语法校验失败', {
          path: draft.rel, checker: 'node --check', reason: redactText(reason || 'Node 语法检查未通过'),
        })
      }
    }
    return { javascript: true }
  } finally { scratch.close() }
}
