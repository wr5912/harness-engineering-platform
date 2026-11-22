import type { Check, Finding } from './types.mts'

const folder = 'platform/store/migrations/'
const migration = /^platform\/store\/migrations\/\d{4}_[a-z0-9_]+\.sql$/

export const sqlMigrationsCheck: Check = {
  id: 'C-DATA-03',
  scope: 'files',
  mode: 'block',
  points: ['H', 'L', 'B'],
  run({ git, read }) {
    try { git(['rev-parse', '--verify', 'HEAD']) } catch { return [] }
    const findings: Finding[] = []
    const files = git(['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', folder]).split('\0').filter(path => migration.test(path))
    for (const path of files) {
      const prior = git(['show', 'HEAD:' + path])
      if (read(path)?.toString('utf8') !== prior) findings.push({ path, message: '迁移已存在于提交历史；用新的顺序迁移修改 schema' })
    }
    return findings
  },
}
