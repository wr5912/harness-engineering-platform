import { lstat, readdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot } from '@harness-engineering-platform/hep-context/paths'
import { evaluationDatabase, evaluationStaging } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-registration'

try {
  const { positionals: [command], values } = parseArgs({ allowPositionals: true, options: {
    'data-root': { type: 'string' }, run: { type: 'string', multiple: true }, destination: { type: 'string' }, listing: { type: 'boolean' },
  } })
  const root = resolve(values['data-root'] ?? defaultAssetRoot())
  const file = evaluationDatabase()
  const runs = values.run ?? []
  if (command === 'mode') console.log(JSON.stringify(Boolean(file)))
  else if (!file) throw new Error('评测 PostgreSQL 数据源尚未启用')
  else if (command === 'seal' && runs.length === 1) {
    const { saveSealedEvaluation } = await import('@harness-engineering-platform/hep-persistence-postgres/evaluation-sealing')
    const { readEvaluationRun } = await import('@harness-engineering-platform/hep-evaluation/evaluation-files')
    console.log(JSON.stringify(await saveSealedEvaluation(root, file, join(evaluationStaging(root), runs[0]!), runs[0]!, readEvaluationRun)))
  } else {
    const api = await import('@harness-engineering-platform/hep-persistence-postgres/evaluation-maintenance')
    if (command === 'verify') await api.assertEvaluationDatabase(root, file)
    else if (command === 'view' && values.destination && isAbsolute(values.destination)) {
      const destination = resolve(values.destination)
      if (!(await lstat(destination)).isDirectory() || (await readdir(destination)).length) throw new Error('评测读取投影需要独立空目录')
      console.log(JSON.stringify(await api.materializeEvaluation(root, file, destination, runs, values.listing)))
    } else throw new Error('评测存储调用参数无效')
  }
} catch (error) {
  process.stderr.write('evaluation store: ' + (error instanceof Error ? error.message : '评测数据服务不可用') + '\n')
  process.exitCode = 1
}
