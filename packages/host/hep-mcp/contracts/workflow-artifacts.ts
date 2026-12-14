import type { WorkflowArtifact } from './composition-runtime.ts'

export function validateWorkflowArtifacts(value: unknown): WorkflowArtifact[] {
  if (!Array.isArray(value)) throw new Error('LFX Python 产物需要提供产物列表')
  const ids = new Set<string>()
  for (const item of value) {
    if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id)
      || typeof item.filename !== 'string' || !item.filename || /[\\/\r\n\0]/.test(item.filename)
      || typeof item.contentType !== 'string' || !item.contentType || /[\r\n\0]/.test(item.contentType)
      || typeof item.body !== 'string' || (item.internal !== undefined && item.internal !== true)) {
      throw new Error('LFX Python 产物声明无效或 ID 重复')
    }
    ids.add(item.id)
  }
  return value
}
