import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const name = 'AGENTS.md'
const maxFileBytes = 65_536
type Message = { role: string; content: unknown; source?: { kind?: string } }
type Baseline = { kind?: string; baseline?: unknown; form?: unknown; baselineIdentity?: unknown; changes?: unknown }
type RenderInstructions = (files: { absolutePath: string; displayPath: string; content: string }[], options: { maxBytes: number }) => { text: string }

function readInstructions(file: string, limit: number) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) return
    const buffer = Buffer.alloc(stat.size + 1)
    const length = readSync(fd, buffer)
    if (length !== stat.size) return
    return buffer.toString('utf8', 0, length)
  } finally { closeSync(fd) }
}

function baselineBudget(source: Baseline) {
  if (source.baseline !== true || source.form !== 'instructions' || typeof source.baselineIdentity !== 'string') return
  const identity = JSON.parse(source.baselineIdentity)
  const { projectRoot, instructionFileCandidates, localInstructionFileCandidates, maxBytes, maxSourceBytes } = identity ?? {}
  if (projectRoot !== '' || !isDeepStrictEqual(instructionFileCandidates, [name]) || !isDeepStrictEqual(localInstructionFileCandidates, [])) return
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > maxFileBytes || !Number.isSafeInteger(maxSourceBytes) || maxSourceBytes <= 0) return
  return { maxBytes, sourceLimit: Math.min(maxFileBytes, maxSourceBytes) }
}

async function matchesBaseline(file: string, message: Message) {
  const source: Baseline = message.source ?? {}
  const budget = baselineBudget(source)
  if (!budget) return false
  const content = readInstructions(file, budget.sourceLimit)
  if (content === undefined) return false
  const digest = createHash('sha1').update(content).digest('hex')
  if (!isDeepStrictEqual(source.changes, [{ action: 'set', scope: '.\u0000' + name, path: name, digest }])) return false
  const nativeRequire = createRequire(resolve(process.argv[1] ?? '.'))
  const { renderAgentInstructions } = await import(pathToFileURL(nativeRequire.resolve('@deepseek-ai/dsh-agent-instructions')).href) as {
    renderAgentInstructions: RenderInstructions
  }
  const actual = renderAgentInstructions([{ absolutePath: file, displayPath: name, content }], { maxBytes: budget.maxBytes })
  return isDeepStrictEqual(message.content, [{ type: 'text', text: actual.text }])
}

export async function verifySdkWorkspaceInstructions(workspace: string | undefined, messages: readonly Message[]) {
  try {
    if (!workspace) return messages.length === 0
    if (!isAbsolute(workspace) || realpathSync(workspace) !== workspace) return false
    const file = join(workspace, name)
    if (!lstatSync(file, { throwIfNoEntry: false })) return messages.length === 0
    return messages.length === 1 && messages[0]?.role === 'user' && await matchesBaseline(file, messages[0])
  } catch { return false }
}
