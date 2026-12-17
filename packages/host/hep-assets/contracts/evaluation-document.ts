export class EvaluationContractError extends Error {
  readonly code: 'invalid_request' | 'aborted'

  constructor(code: 'invalid_request' | 'aborted', message: string) {
    super(message)
    this.code = code
  }
}

export function invalidEvaluation(message: string): never {
  throw new EvaluationContractError('invalid_request', message)
}

export type CaseCatalog = { case_id: string; scene: string }[]
export const placeholderCaseId = (id: string) => /^U-(?:NEW|XXX)(?:-|$)/.test(id)
export const currentCaseId = /^U-[A-Z]+-(?!000)[0-9]{3}$/

export function sceneCasePrefix(catalog: CaseCatalog, scene: string): string | undefined {
  const prefixes = new Set(catalog.filter(row => row.scene === scene && currentCaseId.test(row.case_id) && !placeholderCaseId(row.case_id))
    .map(row => row.case_id.split('-')[1]))
  return prefixes.size === 1 ? [...prefixes][0] : undefined
}

export function suggestCaseId(catalog: CaseCatalog, scene: string): string {
  const prefix = sceneCasePrefix(catalog, scene)
  if (!prefix) return ''
  const start = `U-${prefix}-`
  const numbers = catalog.filter(row => currentCaseId.test(row.case_id) && row.case_id.startsWith(start)).map(row => Number(row.case_id.slice(start.length)))
  const index = Math.max(0, ...numbers) + 1
  if (index > 999) return ''
  return `${start}${String(index).padStart(3, '0')}`
}

export function validateCaseIds(before: CaseCatalog, after: CaseCatalog): void {
  for (const row of after) {
    if (before.some(old => old.case_id === row.case_id && old.scene === row.scene)) continue
    if (!currentCaseId.test(row.case_id)) throw new Error(`${row.case_id} 的用例编号必须为 U-场景英文缩写-三位数字，场景缩写仅含大写字母，序号为 001～999`)
    if (placeholderCaseId(row.case_id)) throw new Error(`${row.case_id} 使用了占位缩写；请使用所属场景的英文缩写`)
    const peers = after.filter(item => item.case_id !== row.case_id && item.scene === row.scene && currentCaseId.test(item.case_id) && !placeholderCaseId(item.case_id))
    const prefix = sceneCasePrefix(before.filter(item => item.case_id !== row.case_id), row.scene) ?? sceneCasePrefix(peers, row.scene)
    if (peers.length && !prefix) throw new Error(`${row.scene} 的已有编号缩写不一致，请先明确并统一该场景的英文缩写`)
    if (prefix && !row.case_id.startsWith(`U-${prefix}-`)) throw new Error(`${row.scene} 的用例编号必须以 U-${prefix}- 开头`)
  }
}

const caseHeading = /^#### (U-[A-Z0-9-]+)[ \t]+([^\n]+)$/gm
const field = /^\*\*(用户输入(?: ([1-9][0-9]*))?|预期)\*\*[ \t]*$/gm
const toolMarker = /^<!-- required_tool_result: ([A-Za-z0-9_.:-]{1,128})(?:\[([A-Za-z0-9_.:-]{1,64}(?:,[A-Za-z0-9_.:-]{1,64}){0,7})\])? -->$/gm
const fastMarker = '**评估档位：** `fast`'
type FrozenCase = { case_id: string; title: string; inputs: string[]; expected_behavior: string;
  required_tool_result?: { tool: string; actions: string[] } }

function structure(text: string) {
  let fence = ''
  return text.split('\n').map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    const hidden = Boolean(fence || marker)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = ''
    } else if (marker) fence = marker[1]
    return hidden ? ' '.repeat(line.length) : line
  }).join('\n')
}

function requiredTool(body: string, firstField: number, id: string) {
  const markers = [...body.matchAll(toolMarker)]
  if ([...body.matchAll(/^<!-- required_tool_result:/gm)].length !== markers.length || markers.length > 1 || (markers[0] && markers[0].index > firstField)) {
    invalidEvaluation(id + ' 工具回执要求须在用户输入前声明一次合法工具名称')
  }
  if (!markers.length) return
  const [, tool, list] = markers[0], actions = list?.split(',') ?? []
  if (new Set(actions).size !== actions.length) invalidEvaluation(id + ' 工具回执要求的操作不能重复')
  return { tool, actions }
}

function userInput(block: string, id: string, label: string) {
  const lines = block.trim().split('\n').filter(line => line.trim())
  if (lines.some(line => !line.startsWith('>'))) invalidEvaluation(id + ' ' + label + '必须使用 Markdown 引用块')
  const value = lines.map(line => line.replace(/^> ?/, '')).join('\n').trim()
  if (!value) invalidEvaluation(id + ' ' + label + '不能为空')
  return value
}

function parseCase(id: string, title: string, body: string): FrozenCase {
  const masked = structure(body)
  const fields = [...masked.matchAll(field)]
  if (fields.length !== [...masked.matchAll(/^\*\*[^*\n]+\*\*[ \t]*$/gm)].length) invalidEvaluation(id + ' 只允许用户输入和预期两个字段')
  if (!fields.length) invalidEvaluation(id + ' 缺少用户输入和预期')
  const tool = requiredTool(masked, fields[0].index, id)
  const expected = fields.at(-1)!
  const inputs = fields.slice(0, -1)
  if (!inputs.length || expected[1] !== '预期' || inputs.some(match => match[1] === '预期')) invalidEvaluation(id + ' 必须先写用户输入，最后写一次预期')
  if (inputs.length === 1 && inputs[0][2]) invalidEvaluation(id + ' 单轮输入必须使用“用户输入”')
  if (inputs.length > 1 && inputs.some((match, i) => match[2] !== String(i + 1))) invalidEvaluation(id + ' 多轮输入必须从 1 连续编号')
  const prompts = inputs.map((match, i) => userInput(body.slice(match.index + match[0].length, fields[i+1].index), id, match[1]))
  const expected_behavior = body.slice(expected.index + expected[0].length).trim()
  if (!expected_behavior) invalidEvaluation(id + ' 预期不能为空')
  return { case_id: id, title: title.trim(), inputs: prompts, expected_behavior, ...(tool ? { required_tool_result: tool } : {}) }
}

function linesBefore(text: string) {
  const starts = [0]
  for (const match of text.matchAll(/\n/g)) starts.push(match.index + 1)
  return (offset: number) => {
    let low = 0, high = starts.length
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2)
      if (starts[middle] <= offset) low = middle
      else high = middle
    }
    return low
  }
}

function documentHeadings(masked: string, line: (offset: number) => number) {
  const cases = [...masked.matchAll(caseHeading)]
  for (const heading of masked.matchAll(/^(#{1,6})[ \t]+([^\n]+)$/gm)) {
    const level = heading[1].length, title = heading[2]
    if (level === 3 || (level !== 4 && /^[A-Z]-[A-Z0-9-]+(?:\s|$)/.test(title))
      || (level === 4 && title.startsWith('U-') && !/^#### (U-[A-Z0-9-]+)[ \t]+([^\n]+)$/.test(heading[0]))
      || (level === 1 && cases.length && cases[0].index < heading.index)) {
      invalidEvaluation('evaluation.md 第 ' + (line(heading.index) + 1) + ' 行标题层级不支持：使用二级场景标题和四级 U-* 用例标题')
    }
  }
  const others = [...masked.matchAll(/^#### ([A-Z]-[A-Z0-9-]+)\s+/gm)].map(match => match[1]).filter(id => !id.startsWith('U-'))
  if (others.length) invalidEvaluation('evaluation.md 只允许业务 U-* Case：' + others.join('、'))
  if (!cases.length) invalidEvaluation('evaluation.md 至少需要一个 U-* Case')
  const seen = new Set<string>(), duplicates = new Set<string>()
  for (const [, id] of cases) { if (seen.has(id)) duplicates.add(id); seen.add(id) }
  if (duplicates.size) invalidEvaluation('Case ID 重复：' + [...duplicates].sort().join('、'))
  return cases
}

function withTier(id: string, title: string, body: string) {
  const lines = body.split('\n'), first = lines.findIndex(line => line.trim())
  const markers = structure(body).split('\n').flatMap((line, index) => line.startsWith('**评估档位：**') ? [index] : [])
  if (!markers.length) return { fast: false, value: parseCase(id, title, body) }
  if (markers.length !== 1 || markers[0] !== first || lines[first] !== fastMarker) invalidEvaluation(id + ' 评估档位只能在标题下首行标记为 fast')
  lines.splice(first, 1)
  return { fast: true, value: parseCase(id, title, lines.join('\n')) }
}

export function parseEvaluationDocument(content: string, signal?: AbortSignal) {
  if (signal?.aborted) throw new EvaluationContractError('aborted', '用例操作已取消')
  const text = content.replace(/\r\n?/g, '\n'), masked = structure(text), line = linesBefore(text)
  const headings = documentHeadings(masked, line), sections = [...masked.matchAll(/^## ([^\n]+)$/gm)]
  const cases: Record<string, FrozenCase> = {}, ranges: Record<string, { start_line: number; end_line: number }> = {}
  const catalog: { case_id: string; scene: string; fast: boolean }[] = []
  const signatures = new Map<string, string>()
  const documentEnd = line(text.length) + (text.endsWith('\n') ? 0 : 1)
  let section = -1
  for (const [index, heading] of headings.entries()) {
    while (sections[section + 1]?.index < heading.index) section++
    const start = heading.index + heading[0].length, nextCase = headings[index + 1]?.index ?? text.length
    const nextSection = /^## /m.exec(masked.slice(start, nextCase))
    const end = nextSection ? start + nextSection.index : nextCase
    const id = heading[1], { fast, value } = withTier(id, heading[2], text.slice(start, end))
    const signature = JSON.stringify(value.inputs.map(input => input.replace(/\s/g, '')))
    if (signatures.has(signature)) invalidEvaluation('业务测试输入重复：' + signatures.get(signature) + '、' + id)
    signatures.set(signature, id)
    cases[id] = value
    catalog.push({ case_id: id, scene: sections[section]?.[1].trim() ?? '未分组', fast })
    ranges[id] = { start_line: line(heading.index), end_line: end === text.length ? documentEnd : line(end) }
  }
  return { case_ids: catalog.map(row => row.case_id), cases, catalog, ranges,
    scene_ranges: sections.map((match, i) => ({ scene: match[1].trim(), end_line: sections[i+1] ? line(sections[i+1].index) : documentEnd })) }
}
