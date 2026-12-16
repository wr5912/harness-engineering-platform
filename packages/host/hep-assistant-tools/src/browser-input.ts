import { z } from 'zod'

const pages = ['home', 'conversations', 'agents', 'evaluation', 'instances', 'gateway', 'mcp'] as const
const frameFields = {
  frame_title: z.string().trim().min(1).max(240).optional(),
  frame_index: z.number().int().min(0).max(99).optional(),
}
const validFrameIndex = (value: { frame_title?: string; frame_index?: number }) => value.frame_index === undefined || value.frame_title !== undefined
const frameIndexError = { path: ['frame_index'], message: 'frame_index 必须同时提供精确的 frame_title' }
const locator = z.object({
  kind: z.enum(['role', 'label', 'text', 'placeholder', 'test_id']),
  value: z.string().trim().min(1).max(240),
  name: z.string().trim().min(1).max(240).optional(),
  exact: z.boolean().optional(),
  ...frameFields,
}).strict().refine(validFrameIndex, frameIndexError)
const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('click'), locator }).strict(),
  z.object({ action: z.literal('fill'), locator, value: z.string().max(4096) }).strict(),
  z.object({ action: z.literal('press'), locator, key: z.string().trim().min(1).max(80) }).strict(),
  z.object({ action: z.literal('wait_for'), text: z.string().trim().min(1).max(500), ...frameFields }).strict().refine(validFrameIndex, frameIndexError),
])
const screenshot = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('viewport') }).strict(),
  z.object({ scope: z.literal('full_page') }).strict(),
  z.object({ scope: z.literal('element'), locator }).strict(),
])
const inputSchema = z.object({
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('platform'), page: z.enum(pages) }).strict(),
    z.object({ kind: z.literal('instance'), name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/) }).strict(),
  ]),
  actions: z.array(action).max(12).default([]),
  screenshot: screenshot.default({ scope: 'viewport' }),
  timeout_ms: z.number().int().min(1000).max(120000).default(30000),
}).strict()

export type BrowserInspectInput = z.infer<typeof inputSchema>

export function parseBrowserInput(input: unknown): BrowserInspectInput {
  return inputSchema.parse(input)
}
