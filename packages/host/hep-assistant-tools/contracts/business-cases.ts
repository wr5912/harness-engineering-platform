import { currentCaseId, placeholderCaseId } from '@harness-engineering-platform/hep-assets/evaluation-document'
import { z } from 'zod'

const automaticCaseIds = ['U-IDENTITY-001', 'U-ROLE-001'] as const
const caseText = z.string().trim().min(1).max(24000)
  .refine(value => Buffer.byteLength(value, 'utf8') <= 24000, '业务用例正文不能超过 24000 字节')
  .refine(value => !/\bsk-[A-Za-z0-9_-]{12,}\b|(?:api[_-]?key|password|secret|authorization|cookie|token)["']?\s*[:=]\s*["']?[A-Za-z0-9_-]{12,}/i.test(value), '业务用例正文包含凭据样式，请移除后再提交')
const businessCaseSchema = z.object({
  id: z.string().regex(currentCaseId, '业务用例 ID 必须为 U-场景英文缩写-三位数字，缩写仅含大写字母，序号为 001～999，例如 U-CHAT-001').refine(id => !placeholderCaseId(id), '业务用例 ID 必须使用场景英文缩写，不能使用 NEW 或 XXX 占位缩写').refine(id => !automaticCaseIds.some(value => value === id), 'U-IDENTITY-001 和 U-ROLE-001 由平台自动创建；业务用例不能重新定义'),
  title: z.string().trim().min(1).max(240).refine(value => !/\r|\n/.test(value), '业务用例标题必须为单行'),
  inputs: z.union([caseText, z.array(caseText).min(1).max(20)]),
  expected_behavior: caseText.refine(value => !/^#{1,6}\s/m.test(value), '业务用例预期正文不能包含额外 Markdown 标题')
    .describe('描述版本与变体共用的业务处理过程和可观察结果模式；工具使用已核验 API 名称、operationId 或中文能力名，不绑定 MCP 运行时 ID、KEV 等实现路线或特定环境。'),
  fast: z.boolean().default(false),
}).strict()
export const businessCasesSchema = z.array(businessCaseSchema).min(1).max(30)
  .refine(cases => new Set(cases.map(item => item.id)).size === cases.length, '业务用例 ID 不得重复')
