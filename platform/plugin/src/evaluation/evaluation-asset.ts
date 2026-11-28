import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const privateEvaluationMessage = '专用评测工作区只允许评测者查看本地 Run，不开放平台评测和证据读取'

/** 私有标记一旦登记，浏览器和助手均不得通过通用评测接口读取该工作区。 */
export function isPrivateEvaluationWorkspace(root: string): boolean {
  const path = join(root, 'workspace.json')
  if (!existsSync(path)) return false
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return typeof value === 'object' && value !== null && Object.hasOwn(value, 'privateEvaluation')
}
