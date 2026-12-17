import { readFileSync } from 'node:fs'

function range(path, first, last = first) {
  const lines = readFileSync(path, 'utf8').split('\n')
  const start = lines.findIndex(line => line.includes(first))
  const end = lines.findIndex((line, index) => index >= start && line.includes(last))
  if (start < 0 || end < 0) throw new Error(`找不到变异抽样目标 ${path}`)
  return `${path}:${start + 1}-${end + 1}`
}

const samples = {
  'paths-env': {
    ranges: [['packages/host/hep-context/contracts/paths.ts', 'const selected = environment.HEP_ROOT'], ['packages/host/hep-context/contracts/environment-schema.ts', 'const validPort =']],
    command: 'node --test --test-name-pattern="程序与数据根|安装默认环境" packages/tooling/hep-deploy/platform-support/test/paths.test.mjs packages/tooling/hep-deploy/platform-support/test/env-config.test.mjs',
  },
  store: {
    ranges: [['packages/host/hep-persistence-postgres/contracts/postgres-credentials.ts', 'if (!stat.isFile() || stat.mode & 0o077)']],
    command: 'node --test packages/tooling/hep-deploy/platform-support/store/test/core.test.mjs',
  },
  'installation-engine': {
    ranges: [['packages/tooling/hep-deploy/installation-engine.mts', 'if (!options.resume && !options.dryRun && !prompt && !confirmed)']],
    command: 'node --test --test-name-pattern="已有安装非交互|覆盖安装备份" packages/tooling/hep-deploy/test/install.test.mjs',
  },
  'mcp-client-core': {
    ranges: [['packages/host/hep-mcp/src/client-configuration.ts', 'if (!namePattern.test(server.id)', 'ids.has(server.id) || names.has(serverName)']],
    command: 'cd packages/tooling/hep-deploy/platform-support/plugin && node --test --test-name-pattern="业务 Session 跳过" test/mcp-group-v2.test.mjs',
  },
  'mcp-target-identity': {
    ranges: [['packages/host/hep-mcp/src/group-publication.ts', 'if (version === 2 && new Set(target.group.members']],
    command: 'cd packages/tooling/hep-deploy/platform-support/plugin && node --test --test-name-pattern="旧分组可继续读取|v2 分组名称与显示名解耦" test/mcp-group-v2.test.mjs',
  },
}
const sample = process.env.HEP_MUTATION_SAMPLE ?? 'paths-env'
if (!Object.hasOwn(samples, sample)) throw new Error(`未知变异样本 ${sample}`)
if (sample === 'store' && !process.env.HEP_TEST_POSTGRES_IMAGE) throw new Error('Store 样本需要 HEP_TEST_POSTGRES_IMAGE 指向本机已有的 PostgreSQL 17 镜像')

export default {
  mutate: samples[sample].ranges.map(args => range(...args)),
  testRunner: 'command',
  commandRunner: { command: samples[sample].command },
  coverageAnalysis: 'off',
  concurrency: 2,
  reporters: ['json', 'clear-text'],
  jsonReporter: { fileName: `reports/mutation/${sample === 'paths-env' ? 'mutation' : sample}.json` },
  ignorePatterns: ['.git', '.local', '.hep', '.tmp', 'docs', 'packages/tooling/hep-deploy/platform-support/plugin/test/evidence'],
}
