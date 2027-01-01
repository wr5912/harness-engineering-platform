import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { businessAgentsRoot } from '../../packages/host/hep-context/contracts/workspace.ts'
import { checkDshApi, checkRuntimeDshApi } from '../../packages/tooling/hep-deploy/dsh/api.mts'
import { prepareDshUpgrade, rollbackDshUpgrade } from '../../packages/tooling/hep-deploy/dsh/upgrade.mts'

const programRoot = fileURLToPath(new URL('../..', import.meta.url))
const args = parseArgs({ allowPositionals: true, options: {
  to: { type: 'string' }, source: { type: 'string' }, declarations: { type: 'string' },
  'program-root': { type: 'string' }, 'business-root': { type: 'string' }, 'stage-lock': { type: 'string' },
  from: { type: 'string' }, 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} })
const [command] = args.positionals
const options = args.values
const output = (value: object) => console.log(JSON.stringify(value, null, 2))

function checkApi(root: string, business: string | undefined, data: string | undefined) {
  if (!business) throw Error('需要 --business-root 或集成工作区')
  apiReceipt('C-EXT-02', checkDshApi(root, resolve(business), undefined, options.declarations, data))
}

function apiReceipt(id: 'C-EXT-02' | 'DSH-RUNTIME-API', result: ReturnType<typeof checkDshApi>) {
  output({ id, ok: !result.findings.length, ...result })
  process.exitCode = result.findings.length ? 1 : 0
}

function upgrade(root: string, business: string | undefined, data: string | undefined) {
  if (!options.to || options.from || options.apply || options['dry-run'] && options['stage-lock']) throw Error('upgrade 以 --to TAG 预演。只在通过 API 检查后用 --stage-lock 将候选锁写到新文件')
  const plan = prepareDshUpgrade(root, business && resolve(business), {
    to: options.to, source: options.source, declarations: options.declarations, dataRoot: data, stageLock: options['stage-lock'],
  })
  output(plan)
  process.exitCode = plan.phases[1].state === 'fail' ? 1 : 0
}

function rollback(root: string) {
  if (!options.from || options.to || options['stage-lock'] || options.apply && options['dry-run']) throw Error('rollback 需要 --from REPORT，可用 --apply 写入本地来源锁')
  output(rollbackDshUpgrade(root, options.from, options.apply))
}

function run() {
  if (!command || options.help) {
    console.log('用法：hep dsh check [--declarations DIR] [--business-root DIR]\n'
      + '      hep dsh check-runtime-api [--declarations DIR]\n'
      + '      hep dsh upgrade --to TAG [--source GIT] [--declarations DIR] [--dry-run] [--stage-lock FILE]\n'
      + '      hep dsh rollback --from REPORT [--apply]')
    return
  }
  if (args.positionals.length !== 1) throw Error('只接受一个 DSH 子命令')
  const root = resolve(options['program-root'] ?? programRoot)
  const data = process.env.HARNESS_ASSET_ROOT
  if (command === 'check-runtime-api') {
    if (options['business-root']) throw Error('Runtime API 检查使用平台源码与锁定 DSH 声明')
    return apiReceipt('DSH-RUNTIME-API', checkRuntimeDshApi(root, options.declarations, data))
  }
  const business = options['business-root'] ?? process.env.HARNESS_BUSINESS_AGENTS_ROOT ?? (data ? businessAgentsRoot(data) : undefined)
  switch (command) {
    case 'check': return checkApi(root, business, data)
    case 'upgrade': return upgrade(root, business, data)
    case 'rollback': return rollback(root)
    default: throw Error(`未知 DSH 子命令：${command}`)
  }
}

try {
  run()
} catch (error) {
  const message = (error as Error).message
  if (options.json) output({ ok: false, error: message })
  else console.error(`hep dsh: ${message}`)
  process.exitCode = 1
}
