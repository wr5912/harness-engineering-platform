import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '@harness-engineering-platform/hep-context/paths'
import { runGc, storageReport } from '@harness-engineering-platform/hep-deploy/storage-gc'

async function main(args: string[]) {
  const [command, ...rest] = args
  const { values } = parseArgs({ args: rest, options: { root: { type: 'string' }, 'data-root': { type: 'string' }, 'control-root': { type: 'string' },
    'warn-bytes': { type: 'string' }, 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
  if (values.help || !command || ['--help', '-h'].includes(command)) {
    console.log('用法：hep gc [--dry-run | --apply] [--root 程序根] [--data-root 数据根]\nhep doctor storage [--warn-bytes 字节数] [--data-root 数据根] [--control-root 工作区根]')
    return
  }
  const roots = { programRoot: resolve(values.root ?? defaultProgramRoot()), dataRoot: resolve(values['data-root'] ?? defaultAssetRoot()),
    ...(values['control-root'] ? { controlRoot: resolve(values['control-root']) } : {}) }
  if (command === 'storage' && !values.apply && !values['dry-run']) {
    console.log(JSON.stringify(storageReport({ ...roots, warnBytes: values['warn-bytes'] === undefined ? undefined : Number(values['warn-bytes']) }), null, 2))
  } else if (command === 'gc' && !values['warn-bytes'] && !(values.apply && values['dry-run'])) {
    const result = await runGc({ ...roots, apply: values.apply })
    console.log(JSON.stringify(result, null, 2))
    if (result.failed.length) process.exitCode = 1
  } else throw Error('使用 hep gc [--dry-run | --apply] 或 hep doctor storage')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)) }
  catch (error) { console.error(`hep storage: ${(error as Error).message}`); process.exitCode = 2 }
}
