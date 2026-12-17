import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { applyManagedRuntimeSwitch } from '@harness-engineering-platform/hep-deploy/runtime-image'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'

const program = resolve(import.meta.dirname, '../../../..')
const command = 'image-switch'
const help = '用法：hep instance [--repo 数据根] image-switch <实例> --image-id <sha256:ID> [--image-tag <标签>] [--image-fingerprint <指纹>] [--image-platform <系统/架构>] [--dry-run]'

function switchArguments(argv: string[]) {
  const { repo, args } = managedInstanceCommandArgs(argv, command, help)
  if (args.includes('-h') || args.includes('--help')) return null
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    'image-id': { type: 'string' }, 'image-tag': { type: 'string' }, 'image-fingerprint': { type: 'string' },
    'image-platform': { type: 'string' }, 'dry-run': { type: 'boolean' },
  } })
  if (positionals.length !== 1 || !values['image-id']) throw new Error(help)
  return { repo, name: positionals[0]!, request: { id: values['image-id'], tag: values['image-tag'],
    fingerprint: values['image-fingerprint'], platform: values['image-platform'], dryRun: values['dry-run'] } }
}

if (import.meta.main) await runManagedInstanceCli({
  help,
  parse: switchArguments,
  execute: async (dataRoot, { name, request }, signal) => JSON.stringify(await applyManagedRuntimeSwitch(program, dataRoot, name, request, signal)),
})
