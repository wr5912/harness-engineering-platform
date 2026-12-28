import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultProgramRoot } from '../../packages/host/hep-context/contracts/paths.ts'
import { EnvironmentError, explainEnvironment, instancePortRange, loadEnvironment, readEnv, setEnvironment } from '../../packages/host/hep-context/contracts/environment.ts'
import { DEFAULT_PLATFORM_PORT } from '../../packages/host/hep-context/contracts/environment-schema.ts'

const { values: options, positionals } = parseArgs({ allowPositionals: true, options: {
  'program-root': { type: 'string' },
  'data-root': { type: 'string' },
  instance: { type: 'string' },
  file: { type: 'string' },
  layer: { type: 'string' },
  set: { type: 'string', multiple: true },
  save: { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} })

function output(value: object) { console.log(JSON.stringify(value, null, 2)) }

try {
  const [command, ...entries] = positionals
  if (!command || options.help) {
    console.log('用法：hep config lint [--instance ID] [--file FILE --layer platform|instance]\n'
      + '      hep config explain [--instance ID] [--set KEY=value] [--save] [--json]\n'
      + '      hep config set KEY=value [KEY=value ...] [--instance ID] [--json]')
  } else {
    const input = {
      root: resolve(options['program-root'] ?? defaultProgramRoot()),
      dataRoot: options['data-root'] ? resolve(options['data-root']) : undefined,
      instance: options.instance,
    }
    if (command === 'business-default') {
      if (entries.length) throw Error('business-default 不接受额外参数')
      const { readManagedBusinessDefault } = await import('../../packages/host/hep-context/contracts/business-default.ts')
      const managed = readManagedBusinessDefault(input.root)
      output(managed ? { default: managed.default, revision: managed.revision, migration_required: false } : {})
    } else if (command === 'defaults') {
      if (entries.length) throw Error('defaults 不接受额外参数')
      const port = loadEnvironment(input).HEP_PLATFORM_PORT?.value ?? DEFAULT_PLATFORM_PORT
      output({ platformPort: port, instancePortRange: instancePortRange(input.root) })
    } else if (command === 'set') {
      if (options.file || options.layer || options.set || options.save) throw Error('set 直接接受要保存的 KEY=value')
      const result = setEnvironment({ ...input, entries })
      if (options.json) output({ ok: true, ...result })
      else console.log(`已保存 ${result.path} 中的 ${result.keys.join('、')}`)
    } else if (command === 'lint' || command === 'explain') {
      if (entries.length) throw Error('lint 和 explain 不接受位置参数')
      const layer = options.layer ?? 'platform'
      if (layer !== 'platform' && layer !== 'instance') throw Error('--layer 只接受 platform 或 instance')
      if (options.file) {
        if (command !== 'lint' || options.set || options.save || options.instance) throw Error('--file 仅用于单独校验文件')
        readEnv(resolve(options.file), layer, true)
      } else {
        if (options.layer) throw Error('--layer 要与 --file 一起使用')
        if (options.save && (command !== 'explain' || !options.set?.length)) throw Error('--save 仅用于保存 explain 的显式 --set')
        if (options.save) setEnvironment({ ...input, entries: options.set! })
        const values = loadEnvironment({ ...input, overrides: options.save ? undefined : options.set })
        if (command === 'explain') {
          const keys = explainEnvironment(values)
          if (options.json) output({ ok: true, keys })
          else for (const item of keys) {
            console.log(`${item.key.padEnd(29)} ${item.value ?? '未设置'}  ${item.source?.layer ?? '—'}  ${item.source?.path ?? ''}`.trimEnd())
          }
        }
      }
      if (command === 'lint') {
        if (options.json) output({ ok: true, issues: [] })
        else console.log('环境配置校验通过')
      }
    } else throw Error('未知配置子命令')
  }
} catch (error) {
  if (options.json) output({ ok: false, ...(error instanceof EnvironmentError ? { issues: error.issues } : { error: (error as Error).message }) })
  else console.error(`hep config: ${(error as Error).message}`)
  process.exitCode = 1
}
