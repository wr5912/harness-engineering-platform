import { writeSync } from 'node:fs'
import { inspect, parseArgs } from 'node:util'

const commands = {
  init: {
    target: 'agent_id',
    usage: 'usage: dsh-dev init [-h] [--profile {web,sdk}] agent_id',
    help: '\npositional arguments:\n  agent_id             小写 kebab-case Agent ID\n\noptions:\n  -h, --help           show this help message and exit\n  --profile {web,sdk}  Web 交互或官方 TypeScript SDK',
    refusal: 'dsh-dev init 已停用：业务 Harness 必须在 business-agents 中创建和维护',
  },
  'mcp-promote': {
    target: 'name',
    usage: 'usage: dsh-dev mcp-promote [-h] name',
    help: '\npositional arguments:\n  name\n\noptions:\n  -h, --help  show this help message and exit',
    refusal: 'mcp-promote 已停用：业务 MCP 配置必须通过平台服务目录管理',
  },
}

type RetiredCommand = keyof typeof commands
type Argument = 'help' | 'target' | 'extra' | 'profile' | { error: string }
type OptionToken = { name: string; rawName: string; value?: string; inlineValue?: boolean }

const helpOptions = {
  help: { type: 'boolean', short: 'h' },
  h: { type: 'boolean' }, he: { type: 'boolean' }, hel: { type: 'boolean' },
} as const
const profileOptions = Object.fromEntries(['p', 'pr', 'pro', 'prof', 'profi', 'profil', 'profile']
  .map(name => [name, { type: 'string' as const }]))
const commandOptions = { init: { ...helpOptions, ...profileOptions }, 'mcp-promote': helpOptions }

function looksLikeOption(value: string) {
  return value.startsWith('-') && value.length > 1 && !/^-\d*(?:\.\d+)?$/u.test(value)
}

function readProfile({ value, inlineValue }: OptionToken): Argument {
  if (value === undefined || (!inlineValue && looksLikeOption(value))) return { error: 'argument --profile: expected one argument' }
  if (value === 'web' || value === 'sdk') return 'profile'
  return { error: 'argument --profile: invalid choice: ' + inspect(value) + ' (choose from web, sdk)' }
}

function readOption(token: OptionToken, raw: string, command: RetiredCommand): Argument {
  if (!looksLikeOption(raw)) return 'target'
  if (Object.hasOwn(helpOptions, token.name)) {
    const attached = raw.startsWith('-h') && !/^-h+$/u.test(raw) ? raw.slice(2) : undefined
    const value = token.value ?? attached
    if (value !== undefined) return { error: 'argument -h/--help: ignored explicit argument ' + inspect(value) }
    return 'help'
  }
  if (command === 'init' && token.rawName.startsWith('--') && Object.hasOwn(profileOptions, token.name)) return readProfile(token)
  return 'extra'
}

function retiredArguments(command: RetiredCommand, args: string[]) {
  const { tokens } = parseArgs({ args, options: commandOptions[command], strict: false, tokens: true })
  const seen = new Set<number>()
  const extra: string[] = []
  let hasTarget = false
  for (const token of tokens) {
    if (token.kind === 'option-terminator' || seen.has(token.index)) continue
    seen.add(token.index)
    const raw = args[token.index]
    const result = token.kind === 'positional' ? 'target' : readOption(token, raw, command)
    if (result === 'help' || typeof result === 'object') return result
    if (result === 'profile') continue
    if (result === 'target' && !hasTarget) hasTarget = true
    else extra.push(raw)
  }
  if (!hasTarget) return { error: 'the following arguments are required: ' + commands[command].target }
  if (extra.length) return { error: 'unrecognized arguments: ' + extra.join(' ') }
}

export function refuseRetiredInstanceCommand(command: RetiredCommand, args: string[]) {
  const spec = commands[command]
  const result = retiredArguments(command, args)
  if (result === 'help') {
    writeSync(1, spec.usage + '\n' + spec.help + '\n')
    return 0
  }
  if (result) {
    writeSync(2, spec.usage + '\ndsh-dev ' + command + ': error: ' + result.error + '\n')
    return 2
  }
  writeSync(2, 'dsh-dev failed: ' + spec.refusal + '\n')
  return 1
}
