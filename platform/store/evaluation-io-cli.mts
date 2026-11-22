import { lstat, readdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot } from '../paths.mts'
import { evaluationDatabase, evaluationStaging } from './evaluation-registration.mts'

try {
  const { positionals: [command], values } = parseArgs({ allowPositionals: true, options: {
    'data-root': { type: 'string' }, run: { type: 'string', multiple: true }, destination: { type: 'string' }, listing: { type: 'boolean' },
  } })
  const root = resolve(values['data-root'] ?? defaultAssetRoot())
  const file = evaluationDatabase()
  if (command === 'mode') console.log(JSON.stringify(Boolean(file)))
  else if (!file) throw new Error('评测 PostgreSQL 数据源尚未启用')
  else {
    const api = await import('./evaluation.mts')
    const runs = values.run ?? []
    if (command === 'verify') await api.assertEvaluationDatabase(root, file)
    else if (command === 'seal' && runs.length === 1) console.log(JSON.stringify(await api.saveSealedEvaluation(root, file, join(evaluationStaging(root), runs[0]!), runs[0]!)))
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
