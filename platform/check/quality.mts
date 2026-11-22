import { join } from 'node:path'
import type { Context, Finding } from './types.mts'
import { additionalMetrics, extraQuality, pythonSource } from './quality-tools.mts'
import { floatingPromiseMetrics } from './isolation.mts'

export const metrics = ['max-depth', 'max-lines', 'max-lines-per-function', 'sonarjs/cognitive-complexity', 'floating-promise', ...additionalMetrics]

export async function quality(context: Context): Promise<Finding[]> {
  const { root, files, read, size } = context
  const sources = files.filter(path => (/\.[cm]?[tj]sx?$/.test(path) || pythonSource.test(path))
    && !/\.d\.ts$|\.test\.[cm]?[tj]sx?$|(?:^|\/)test_.*\.py$|_test\.py$/.test(path)
    && !/(?:^|\/)(?:\.[^/]+|tests?|fixtures?|examples?|templates?|node_modules|dist|lib|artifacts|evidence)(?:\/|$)/.test(path)
    // C-DATA-01 处置超出入仓合同的历史制品，源码度量跳过这些体积失控的文件。
    && size(path) <= 1_000_000)
  if (!sources.length) return []
  const [{ ESLint }, { default: tseslint }, { default: sonarjs }] = await Promise.all([
    import('eslint'), import('typescript-eslint'), import('eslint-plugin-sonarjs'),
  ])
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: {
      files: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'],
      languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
      plugins: { sonarjs },
      linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'off' },
      rules: {
        'max-depth': ['error', 3],
        'max-lines-per-function': ['error', { max: 80, skipBlankLines: true, skipComments: true }],
        'sonarjs/cognitive-complexity': ['error', 15],
        'max-lines': ['error', { max: 800, skipBlankLines: true, skipComments: true }],
      },
    },
  })
  const findings: Finding[] = [...extraQuality(context, sources), ...floatingPromiseMetrics(context)]
  for (const path of sources.filter(file => !pythonSource.test(file))) {
    const data = read(path)?.toString('utf8')
    if (!data) continue
    for (const result of await eslint.lintText(data, { filePath: join(root, path) })) {
      for (const issue of result.messages) {
        if (issue.fatal) findings.push({ path, line: issue.line, message: '修复源文件语法或检查解析配置' })
        else if (issue.ruleId) findings.push({ path, line: issue.line, metric: issue.ruleId, message: `降低复杂度或拆分超长代码（${issue.ruleId}）` })
      }
    }
  }
  return findings
}
