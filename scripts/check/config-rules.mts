import { basename } from 'node:path'
import type { Check, Context, Finding } from './types.mts'

export const managedEnvName = /^(?:hep-platform|hep-instance)\.env$/

async function issues(context: Context, id: string): Promise<Finding[]> {
  const files = context.files.filter(path => managedEnvName.test(basename(path)))
  if (!files.length) return []
  const { parseEnv, instanceEnvName } = await import('../../packages/host/hep-context/contracts/environment.ts')
  return files.flatMap(path => {
    const data = context.read(path)
    if (!data) return []
    const layer = basename(path) === instanceEnvName ? 'instance' : 'platform'
    return parseEnv(data.toString('utf8'), layer, path).issues.filter(item => item.id === id)
      .map(item => ({ path, line: item.line, message: item.key ? item.key + ' ' + item.message : item.message }))
  })
}

export const configRules: Check[] = ['C-CFG-01', 'C-CFG-05'].map(id => ({
  id, mode: 'block', scope: 'files', points: ['H', 'L'], run: context => issues(context, id),
}))
