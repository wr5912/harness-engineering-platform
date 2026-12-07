import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { programRoot } from '../workspace.ts'
import { AssetOperationError } from '../tasks/asset-error.ts'

const execute = promisify(execFile)
interface ParsedEvaluation {
  scene_ranges: { scene: string; end_line: number }[]
  ranges: Record<string, { start_line: number; end_line: number }>
  case_ids: string[]
  cases: Record<string, { case_id: string; title: string; inputs: string[]; expected_behavior: string }>
  catalog: { case_id: string; scene: string; fast: boolean }[]
}

/** 原文和新增草稿均调用当前研究合同，不维护另一套 Case 解析规则。 */
export async function parseEvaluationDocument(root: string, content: string, signal?: AbortSignal): Promise<ParsedEvaluation> {
  if (signal?.aborted) throw new AssetOperationError('aborted', '用例操作已取消')
  const temp = await mkdtemp(join(tmpdir(), 'harness-case-contract-'))
  const file = join(temp, 'evaluation.md')
  try {
    await writeFile(file, content)
    const code = 'import json,sys\nfrom pathlib import Path\nsys.path.insert(0,sys.argv[1])\nfrom evaluation_contract import load_evaluation\nprint(json.dumps(load_evaluation(Path(sys.argv[2]), include_ranges=True),ensure_ascii=False))'
    const { stdout } = await execute(process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10', ['-c', code, join(programRoot(), 'runtime/research'), file], { cwd: root, signal, timeout: 15000, maxBuffer: 10 * 1024 * 1024 })
    return JSON.parse(stdout)
  } catch (error) {
    if (signal?.aborted) throw new AssetOperationError('aborted', '用例操作已取消')
    const reason = (error as { stderr?: string }).stderr?.trim().split('\n').at(-1)
    // 诊断只取合同错误末行；不把输入正文和 Python 参数写入错误回执。
    throw new AssetOperationError('invalid_request', reason?.startsWith('ValueError:') ? reason.slice('ValueError:'.length).trim() : 'evaluation.md 合同解析失败')
  } finally { await rm(temp, { recursive: true, force: true }) }
}
