import { invalidEvaluation } from '@harness-engineering-platform/hep-assets/evaluation-document'

type CaseIdCatalog = { case_ids: readonly string[]; catalog: readonly { case_id: string; fast: boolean }[] }
type CasePatternToken = '*' | ((character: string) => boolean)

const codePoint = (character: string) => character.codePointAt(0)!

function characterRangeParts(characters: string[]): string[][] {
  const parts: string[][] = []
  let start = 0
  for (let separator = characters.indexOf('-', characters[0] === '!' ? 2 : 1); separator >= 0;
    separator = characters.indexOf('-', separator + 3)) {
    parts.push(characters.slice(start, separator))
    start = separator + 1
  }
  const last = characters.slice(start)
  if (last.length || !parts.length) parts.push(last)
  else parts[parts.length - 1].push('-')
  for (let index = parts.length - 1; index > 0; index--) {
    const before = parts[index - 1], after = parts[index]
    if (codePoint(before.at(-1)!) > codePoint(after[0])) {
      parts.splice(index - 1, 2, [...before.slice(0, -1), ...after.slice(1)])
    }
  }
  return parts
}

function matchCharacterClass(content: string) {
  const parts = characterRangeParts([...content])
  const excluded = parts[0][0] === '!'
  if (excluded) {
    parts[0].shift()
    if (!parts[0].length && parts.length > 1) parts.splice(0, 2, ['-', ...parts[1]])
  }
  const literals = new Set(parts.flat())
  const ranges = parts.slice(1).map((after, index) => [codePoint(parts[index].at(-1)!), codePoint(after[0])])
  return (character: string) => {
    const code = codePoint(character)
    return (literals.has(character) || ranges.some(([first, last]) => first <= code && code <= last)) !== excluded
  }
}

function characterClass(pattern: string, start: number) {
  const excluded = pattern[start] === '!'
  const first = excluded ? start + 1 : start
  const end = pattern.indexOf(']', first + Number(pattern[first] === ']'))
  if (end < 0) return undefined
  return { end, matches: matchCharacterClass(pattern.slice(start, end)) }
}

function tokenize(pattern: string): CasePatternToken[] {
  const tokens: CasePatternToken[] = []
  for (let index = 0; index < pattern.length; index++) {
    const token = pattern[index]
    const group = token === '[' ? characterClass(pattern, index + 1) : undefined
    if (group) {
      tokens.push(group.matches)
      index = group.end
    } else if (token === '*') tokens.push('*')
    else if (token === '?') tokens.push(() => true)
    else tokens.push(character => character === token)
  }
  return tokens
}

function matchesPattern(caseId: string, tokens: CasePatternToken[]): boolean {
  let character = 0, token = 0, lastStar = -1, firstAfterStar = 0
  while (character < caseId.length) {
    const match = tokens[token]
    if (match === '*') {
      lastStar = token++
      firstAfterStar = character
    } else if (match?.(caseId[character])) {
      token++
      character++
    } else if (lastStar >= 0) {
      token = lastStar + 1
      character = ++firstAfterStar
    } else return false
  }
  return tokens.slice(token).every(match => match === '*')
}

function patternSelection(caseIds: readonly string[], patterns: readonly string[]): string[] {
  const unmatched: string[] = [], selected = new Set<string>()
  for (const pattern of patterns) {
    const tokens = tokenize(pattern)
    const matches = caseIds.filter(id => matchesPattern(id, tokens))
    if (!matches.length) unmatched.push(pattern)
    for (const id of matches) selected.add(id)
  }
  if (unmatched.length) invalidEvaluation('未匹配 Case 模式：' + unmatched.join('、'))
  return caseIds.filter(id => selected.has(id))
}

export function selectEvaluationCaseIds(evaluation: CaseIdCatalog, { mode, patterns = [] }: {
  mode: 'fast' | 'full'; patterns?: readonly string[]
}): string[] {
  if (patterns.length) return patternSelection(evaluation.case_ids, patterns)
  if (mode === 'full') return [...evaluation.case_ids]
  const fast = evaluation.catalog.filter(item => item.fast).map(item => item.case_id)
  if (!fast.length) invalidEvaluation('evaluation.md 没有标记 fast 的 Case；请标记或使用 --mode full/--case')
  return fast
}

export function evaluationExecution<T>(evaluation: { case_ids: readonly string[]; cases: Record<string, T> }, caseIds: readonly string[]): T[] {
  if (!caseIds.length) invalidEvaluation('至少显式选择一个 Case')
  const selected = new Set(caseIds)
  if (selected.size !== caseIds.length) invalidEvaluation('Case 不能重复选择')
  const unknown = caseIds.filter(id => !Object.hasOwn(evaluation.cases, id))
  if (unknown.length) invalidEvaluation('未定义的 Case：' + unknown.join('、'))
  return evaluation.case_ids.filter(id => selected.has(id)).map(id => evaluation.cases[id])
}
