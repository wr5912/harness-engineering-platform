import { redactText } from '../redact.ts'
import { projectFeedbackSelection as project, readNativeFeedback as read } from '../../../../packages/business-feedback/src/evidence.ts'
export * from '../../../../packages/business-feedback/src/evidence.ts'

/** 管理宿主沿用证据导出策略；业务插件从实际 R01 获取同一类可信策略。 */
export const projectFeedbackSelection = project.bind(undefined, redactText)
export const readNativeFeedback = read.bind(undefined, redactText)
