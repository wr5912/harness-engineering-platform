import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'

export interface DataRootCheck {
  workspaceId?: string
  skills: number
  missing: string[]
}

function countSkills(root: string): number {
  const directory = join(managerHome(root), 'skills')
  if (!existsSync(directory) || !statSync(directory).isDirectory()) return 0
  return readdirSync(directory).filter(name => existsSync(join(directory, name, 'SKILL.md'))).length
}

/** 读取工作区元信息；缺失的说明或配置只进入诊断。 */
export function inspectDataRoot(root: string): DataRootCheck {
  const missing: string[] = []
  for (const name of ['workspace.json', 'AGENTS.md', 'config']) {
    if (!existsSync(join(root, name))) missing.push(name)
  }
  const skills = countSkills(root)
  let workspaceId: string | undefined
  try {
    const value = JSON.parse(readFileSync(join(root, 'workspace.json'), 'utf8'))
    if (typeof value?.id === 'string') workspaceId = value.id
  } catch {
    if (!missing.includes('workspace.json')) missing.push('workspace.json（无效）')
  }
  return { workspaceId, skills, missing }
}
