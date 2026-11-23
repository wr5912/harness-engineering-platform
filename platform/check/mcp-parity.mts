import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Script } from 'node:vm'
import { defaultAssetRoot } from '../paths.mts'
import { businessAgentsRoot } from '../plugin/src/workspace.ts'
import type { Check } from './types.mts'

const registryFile = '.hep/mcp-connection-differences.json'
const copyPath = /^agents\/[a-z0-9]+(?:-[a-z0-9]+)*\/dsh\/managed\/mcp-manager\/connection\.ts$/
const safeUrl = 'http://127.0.0.1/weather.json'
const examples = [
  ['native-no-address', { id: 'weather' }],
  ['native-anonymous', { id: 'weather', url: safeUrl }],
  ['native-empty-header', { id: 'weather', url: safeUrl, headers: [{ name: 'X-Fixture', value: '' }] }],
  ['openapi-anonymous', { id: 'weather', specUrl: safeUrl }],
  ['openapi-empty-credential', { id: 'weather', specUrl: safeUrl, authType: 'credential' }],
  ['openapi-login-incomplete', { id: 'weather', specUrl: safeUrl, authType: 'login' }],
  ['openapi-login-default-token-path', { id: 'weather', specUrl: safeUrl, authType: 'login', loginUrl: safeUrl,
    loginUsername: 'fixture', loginPassword: 'fixed-fixture-input' }],
] as const
type Outcome = 'ready' | 'blocked'
type Difference = { case: string; platform: Outcome; business: Outcome }
type Registration = { path: string; expires: string; reason: string; differences: Difference[] }

function registrations(root: string) {
  const value = JSON.parse(readFileSync(join(root, registryFile), 'utf8')) as { schemaVersion: number; copies: Registration[] }
  if (value.schemaVersion !== 1 || !Array.isArray(value.copies)) throw new Error(`${registryFile} 的版本或记录列表无效`)
  const byPath = new Map<string, Registration>()
  for (const item of value.copies) {
    const date = new Date(item?.expires)
    if (!item || typeof item.path !== 'string' || !copyPath.test(item.path) || byPath.has(item.path)
      || typeof item.reason !== 'string' || !item.reason.trim() || !Number.isFinite(+date)
      || date.toISOString().slice(0, 10) !== item.expires || !Array.isArray(item.differences)) throw new Error(`${registryFile} 中的副本记录无效`)
    byPath.set(item.path, item)
  }
  return byPath
}

function observe(root: string, file: string): Outcome[] {
  if (!lstatSync(file).isFile()) throw new Error('MCP 行为输入必须是仓内普通文件')
  const actual = relative(realpathSync(root), realpathSync(file))
  if (isAbsolute(actual) || actual === '..' || actual.startsWith('..' + sep)) {
    throw new Error('MCP 行为输入必须是仓内普通文件')
  }
  const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript')
  const compiled = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } })
  const probe = new Script(`
    const exports = Object.create(null);
    ${compiled.outputText}
    JSON.stringify(${JSON.stringify(examples)}.map(([id, input]) => {
      const issue = exports.connectionIssue(input);
      const blocked = typeof issue === 'string' && issue.length > 0;
      if (!blocked && issue !== undefined) throw new Error(id + ': connectionIssue 回执无效');
      let rejected = false;
      try { exports.assertConnectionReady(input); } catch (error) {
        if (!blocked || !(error instanceof Error) || !error.message.includes(issue)) throw error;
        rejected = true;
      }
      if (blocked !== rejected) throw new Error(id + ': 连接提示与实际预检结果不同');
      return blocked ? 'blocked' : 'ready';
    }));`, { filename: file })
  const result = probe.runInNewContext(Object.create(null), { timeout: 1000,
    contextCodeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' })
  return JSON.parse(result) as Outcome[]
}

/** 历史固定来源仍按原版本装载，此处只比较当前业务工作树中的副本。 */
export function checkMcpConnectionParity(programRoot: string, businessRoot: string, now = new Date()) {
  const remaining = registrations(programRoot)
  const today = now.toISOString().slice(0, 10)
  const agents = join(businessRoot, 'agents')
  if (!existsSync(join(businessRoot, 'manifest.yaml'))) throw new Error('C-CON-07 缺少业务清单，无法确认当前 MCP 副本')
  const copies = readdirSync(agents, { withFileTypes: true }).filter(item => item.isDirectory()).map(item =>
    `agents/${item.name}/dsh/managed/mcp-manager`).filter(path => existsSync(join(businessRoot, path)))
  const platform = observe(programRoot, join(programRoot, 'plugins/mcp-manager/connection.ts'))
  for (const copy of copies) {
    const path = copy + '/connection.ts'
    const expected = remaining.get(path)
    if (!expected) throw new Error(`C-CON-07 当前副本未登记：${path}`)
    if (expected.expires < today) throw new Error(`C-CON-07 ${path} 的登记已到期（${expected.expires} UTC）`)
    const actual = observe(businessRoot, join(businessRoot, path))
    const differences = examples.flatMap(([key], index): Difference[] => actual[index] === platform[index] ? []
      : [{ case: key, platform: platform[index]!, business: actual[index]! }])
    const byCase = (a: Difference, b: Difference) => a.case.localeCompare(b.case)
    if (!isDeepStrictEqual(differences.sort(byCase), expected.differences.toSorted(byCase))) {
      throw new Error(`C-CON-07 ${path} 的行为与登记不符：${JSON.stringify(differences)}`)
    }
    remaining.delete(path)
  }
  if (remaining.size) throw new Error(`C-CON-07 已无当前副本，请删除失效登记：${[...remaining.keys()].join('、')}`)
}

export const mcpConnectionParityCheck: Check = {
  id: 'C-CON-07', mode: 'block', scope: 'files', points: ['L'],
  run({ root }) {
    // 到期和未登记差异是检查失败，观察期也不能放行。
    checkMcpConnectionParity(root, businessAgentsRoot(defaultAssetRoot()))
    return []
  },
}
