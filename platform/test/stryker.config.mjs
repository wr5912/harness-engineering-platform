import { readFileSync } from 'node:fs'

function range(path, marker) {
  const offset = readFileSync(path, 'utf8').split('\n').findIndex(line => line.includes(marker))
  if (offset < 0) throw new Error(`找不到变异抽样目标 ${path}`)
  return `${path}:${offset + 1}-${offset + 1}`
}

export default {
  mutate: [range('platform/paths.mts', 'const selected = environment.HEP_ROOT'),
    range('platform/env/schema.mts', 'const validPort =')],
  testRunner: 'command',
  commandRunner: { command: 'node --test --test-name-pattern="程序与数据根|安装默认环境" platform/test/paths.test.mjs platform/test/env-config.test.mjs' },
  coverageAnalysis: 'off',
  concurrency: 2,
  reporters: ['json', 'clear-text'],
  ignorePatterns: ['.git', '.local', 'runtime', 'plugins', 'docs', 'platform/deploy', 'platform/plugin/node_modules'],
}
