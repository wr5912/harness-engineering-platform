import type { Check, Finding } from './types.mts'

const folder = 'packages/host/hep-persistence-postgres/resources/migrations/'
const legacyFolder = 'packages/tooling/hep-deploy/platform-support/store/migrations/'
const migration = /^\d{4}_[a-z0-9_]+\.sql$/

export const sqlMigrationsCheck: Check = {
  id: 'C-DATA-03',
  scope: 'files',
  mode: 'block',
  points: ['H', 'L', 'B'],
  run({ allFiles, git, read }) {
    try { git(['rev-parse', '--verify', 'HEAD']) } catch { return [] }
    const findings: Finding[] = []
    const files = git(['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', folder, legacyFolder]).split('\0')
    for (const priorPath of files) {
      const priorFolder = priorPath.startsWith(legacyFolder) ? legacyFolder : folder
      const filename = priorPath.slice(priorFolder.length)
      if (!migration.test(filename)) continue
      const path = folder + filename
      const prior = Buffer.from(git(['show', 'HEAD:' + priorPath]))
      if (!read(path)?.equals(prior)) findings.push({ path, message: '已提交的 SQL 迁移须在 H14 保留原名和原字节；修改 schema 请追加迁移' })
    }
    for (const path of allFiles) {
      if (path.startsWith(legacyFolder) && migration.test(path.slice(legacyFolder.length)) && read(path)) {
        findings.push({ path, message: 'SQL 迁移的现行资源目录已归 H14，旧目录已退役' })
      }
    }
    return findings
  },
}
