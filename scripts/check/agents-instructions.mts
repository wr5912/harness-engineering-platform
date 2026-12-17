import type { Check, Finding } from './types.mts'

const rootInstructions = new Set(['AGENTS.md', 'AGENTS.override.md'])
const engineeringInstructions = /^(?:apps|packages|scripts|examples|docs|platform|runtime|plugins)\/(?:.+\/)?AGENTS(?:\.override)?\.md$/
const excludedDirectory = /(?:^|\/)(?:test|tests|fixtures|node_modules|dist|lib)\//
const ruleId = /\bC-[A-Z]+-\d{2}\b/g
const limit = 10_000

export function agentsInstructionsCheck(knownRule: (id: string) => boolean): Check {
  return {
    id: 'C-AGENTS-01', mode: 'ratchet', scope: 'files', points: ['L'], metrics: ['root-size', 'unmapped-rule'],
    run({ files, read }) {
      const findings: Finding[] = []
      for (const path of files) {
        const root = rootInstructions.has(path)
        if (!root && (!engineeringInstructions.test(path) || excludedDirectory.test(path))) continue
        const data = read(path)
        if (!data) continue
        if (root && data.byteLength > limit) findings.push({ path, metric: 'root-size',
          message: `根研发指引为 ${data.byteLength} 字节，请将目录约定下沉至 ${limit} 字节以内` })
        let fence: string | undefined
        for (const [offset, line] of data.toString('utf8').split('\n').entries()) {
          const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
          if (delimiter) {
            if (!fence) fence = delimiter
            else if (fence[0] === delimiter[0] && delimiter.length >= fence.length) fence = undefined
            continue
          }
          if (fence || !/必须|禁止|不得/.test(line) || line.includes('【判断】')
              || [...line.matchAll(ruleId)].some(([id]) => knownRule(id))) continue
          findings.push({ path, line: offset + 1, metric: 'unmapped-rule',
            message: '为该要求标注已实现的检查 ID 或【判断】' })
        }
      }
      return findings
    },
  }
}
