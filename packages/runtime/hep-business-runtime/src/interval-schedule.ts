import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { NativeTask } from './native-schedule.ts'

export const intervalScheduleToolName = 'schedule_create_interval'

interface IntervalScheduleService {
  create(request: { title: string; prompt: string; timing: { kind: 'every'; every_seconds: number };
    target: { kind: 'session'; sessionId: SessionId } }, actor: SessionId, signal: AbortSignal):
    Promise<NativeTask>
}

/** 不接收墙钟或时区；原生调度在接受请求时用宿主时钟计算第一次投递。 */
export function intervalScheduleTool(service: IntervalScheduleService): ToolDefinition {
  return {
    name: intervalScheduleToolName,
    description: '在当前会话创建固定间隔任务：首次在系统受理后经过一个完整间隔投递，此后按同一间隔重复。用于用户明确要求每隔 N 分钟且未指定开始时刻的情形；需要指定开始时刻时使用 schedule_create。',
    parameters: { type: 'object', additionalProperties: false, required: ['title', 'prompt', 'interval_minutes'], properties: {
      title: { type: 'string', description: '简短任务名称，最多 120 字符。' },
      prompt: { type: 'string', description: '每次投递到当前会话的指令，不得为空。' },
      interval_minutes: { type: 'integer', description: '正整数分钟数，最多 525600；每 3 分钟传 3。不接收时区、时间戳或重复规则。' },
    } },
    output: {
      schema: { type: 'object', additionalProperties: false, required: ['id', 'kind', 'title', 'scheduledAt', 'everySeconds', 'status', 'prompt', 'updatedAt', 'target'], properties: {
        id: { type: 'string' }, kind: { type: 'string', const: 'every' }, title: { type: 'string' }, scheduledAt: { type: 'string' },
        everySeconds: { type: 'integer' }, status: { type: 'string' }, prompt: { type: 'string' }, updatedAt: { type: 'string' },
        target: { type: 'object', properties: { kind: { type: 'string' }, sessionId: { type: 'string' } } },
      } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(raw, exec) {
      const agent = exec.agent, header = agent?.session.header
      if (!agent || !header || header.origin === 'subagent' || (header.delegationDepth ?? 0) !== 0)
        throw new Error('自动化任务只能由当前主会话创建')
      const args = raw as { title?: unknown; prompt?: unknown; interval_minutes?: unknown } | null
      const minutes = args?.interval_minutes
      if (!args || Object.keys(args).some(key => !['title', 'prompt', 'interval_minutes'].includes(key))
        || typeof args.title !== 'string' || !args.title.trim() || typeof args.prompt !== 'string' || !args.prompt.trim()
        || typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 525600)
        throw new Error('请提供任务名称、投递指令和有效的整数间隔分钟数，不要同时指定开始时刻')
      exec.signal.throwIfAborted()
      const sessionId = agent.session.id
      const task = await service.create({ title: args.title, prompt: args.prompt, timing: { kind: 'every', every_seconds: minutes * 60 },
        target: { kind: 'session', sessionId } }, sessionId, exec.signal)
      return { id: task.id, kind: task.kind, title: task.title, scheduledAt: task.scheduledAt,
        everySeconds: task.everySeconds, status: task.status, prompt: task.prompt, updatedAt: task.updatedAt, target: task.target }
    },
  }
}
