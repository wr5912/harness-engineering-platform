import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '@harness-engineering-platform/hep-context/paths'
import { runGc, storageReport } from '@harness-engineering-platform/hep-deploy/storage-gc'
import { cleanTmp } from '@harness-engineering-platform/hep-deploy/temporary-gc'
import { contract } from '@harness-engineering-platform/hep-context/directory-layout'

async function main(args: string[]) {
  const [command, ...rest] = args
  const { values } = parseArgs({ args: rest, options: { root: { type: 'string' }, 'data-root': { type: 'string' }, 'control-root': { type: 'string' },
    'warn-bytes': { type: 'string' }, 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, json: { type: 'boolean' },
    tmp: { type: 'boolean' }, automatic: { type: 'boolean' }, standalone: { type: 'string' },
    help: { type: 'boolean', short: 'h' } } })
  if (values.help || !command || ['--help', '-h'].includes(command)) {
    console.log('用法：hep gc [--dry-run | --apply] [--root 程序根] [--data-root 数据根]\n'
      + 'hep gc --tmp [--control-root 工作区根 | --standalone 安装根] [--dry-run | --apply [--automatic]]\n'
      + 'hep doctor storage [--warn-bytes 字节数] [--data-root 数据根] [--control-root 工作区根]')
    return
  }
  const roots = { programRoot: resolve(values.root ?? defaultProgramRoot()), dataRoot: resolve(values['data-root'] ?? defaultAssetRoot()),
    ...(values['control-root'] ? { controlRoot: resolve(values['control-root']) } : {}) }
  if (values.apply && values['dry-run']) throw Error('--apply 与 --dry-run 互斥')
  if (values.tmp) {
    if (command !== 'gc' || values['warn-bytes'] || values.standalone && (values['control-root'] || values.root || values['data-root'])) {
      throw Error('使用 hep gc --tmp [--control-root 工作区根 | --standalone 安装根]')
    }
    const control = roots.controlRoot ?? resolve(roots.programRoot, '..')
    if (!values.standalone && (roots.programRoot !== resolve(control, contract.repositories.program)
      || roots.dataRoot !== resolve(control, contract.repositories.data))) throw Error('所选程序根和数据根须归属同一五仓工作区')
    const result = cleanTmp(resolve(values.standalone ?? control), {
      layout: values.standalone ? 'standalone' : 'workspace', apply: values.apply, automatic: values.automatic,
    })
    console.log(JSON.stringify(result, null, 2))
    if ('failed' in result && result.failed.length) process.exitCode = 1
    return
  }
  if (values.automatic || values.standalone) throw Error('--automatic 和 --standalone 须与 --tmp 一起使用')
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
