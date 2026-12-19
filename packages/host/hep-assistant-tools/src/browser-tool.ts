import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Peer } from './assistant-authority.ts'
import type { BrowserInspector } from './browser.ts'
import { wireValue } from './assistant-output.ts'

type Attachments = Pick<AttachmentStore, 'saveImage'>

function inspectionReceipt(value: Record<string, any>) {
  return wireValue({ kind: 'platform-operation', domain: 'browser', action: 'inspect',
    state: value.ok === false ? 'failed' : 'completed', result: value })
}

export async function inspectBrowserTool(browser: BrowserInspector | undefined, attachments: Attachments | undefined,
  input: object, signal: AbortSignal, peer: Peer, present: (message: ReturnType<typeof createUserMessage>) => void) {
  if (!browser) throw new Error('当前平台未装载页面核验能力')
  const { _screenshot: screenshot, ...value } = await browser(input, signal, peer)
  if (!screenshot) return inspectionReceipt(value)
  const fail = (error: string) => inspectionReceipt({ ...value, ok: false, visual_review: 'unavailable', error })
  if (!attachments) return fail('页面核验已完成，但当前 DSH 未提供原生图片附件存储，截图未进入会话。')
  try {
    const attachment = await attachments.saveImage({ data: screenshot.bytes, mediaType: 'image/png', name: 'platform-browser-inspection.png' })
    present(createUserMessage({ content: [{ type: 'image', attachment }], source: { kind: 'ptc-mode' } as any }))
    value.visual_review = 'attached'
    value.screenshot = { ...(value.screenshot ?? {}), attachment_id: attachment.attachmentId,
      media_type: attachment.mediaType, width: attachment.width, height: attachment.height }
  } catch (error) {
    return fail(`页面核验已完成，但截图写入 DSH 原生附件失败：${error instanceof Error ? error.message : String(error)}`)
  }
  return inspectionReceipt(value)
}
