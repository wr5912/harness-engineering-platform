import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { rmSync } from 'node:fs'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_SCHEMA, Type, load } from 'js-yaml'
import { programRoot } from '../workspace.ts'
import { atomicWrite } from '../tasks/files.ts'
import { AssetOperationError } from '../tasks/asset-error.ts'
import { redactText } from '../redact.ts'
import { createWorkspaceOperation } from '../../../workspace-scratch.mts'

type Draft = { rel: string; content: string | Buffer | null }
const schema = DEFAULT_SCHEMA.extend(new Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: value => value }))

/** 只检查本批文本语法，不导入模块、不解析依赖、不执行 YAML !!js。 */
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
        const ts = createRequire(join(programRoot(), 'platform/plugin/package.json'))('typescript') as typeof import('typescript')
        // 声明文件按普通 TypeScript 名称解析，避免为 .d.ts 生成输出。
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
  const temporary = createWorkspaceOperation(programRoot(), 'asset-syntax')
  try {
    for (const draft of javascript) {
      cancelled()
      atomicWrite(join(temporary, draft.rel), draft.content)
      try {
        await promisify(execFile)(process.execPath, ['--check', join(temporary, draft.rel)], {
          cwd: temporary, env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 20_000, signal,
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
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}
