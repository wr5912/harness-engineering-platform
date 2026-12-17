import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { KEV_COMMIT } from '../../src/kev-data/native-input.mts'

export const hasKevUpstream = Boolean(process.env.KEV_UPSTREAM_ROOT)

export function callKevUpstream<Result>(body: string, input: unknown): Result {
  const { KEV_UPSTREAM_ROOT: root, HEP_PYTHON: python } = process.env
  assert.ok(root && python, '通过工作区环境加载固定 KEV 源码和 Python')
  const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim()
  assert.equal(commit, KEV_COMMIT, 'KEV 原生对照使用锁定提交')
  const output = execFileSync(python, ['-B', '-c', `
import importlib.util
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("kev_reference_api", root / "kev/api.py")
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)
request = json.load(sys.stdin)
${body}
print(json.dumps(result, ensure_ascii=False, allow_nan=False))
`, root], { input: JSON.stringify(input), encoding: 'utf8', timeout: 30_000, maxBuffer: 256 * 1024 })
  return JSON.parse(output) as Result
}
