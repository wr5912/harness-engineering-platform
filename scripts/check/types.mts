export type Point = 'H' | 'L' | 'B' | 'I' | 'D' | 'R'
export type Finding = { path: string, relatedPath?: string, line?: number, relatedLine?: number, message: string, metric?: string, detail?: string, fingerprint?: string, exemptUntil?: string }
export type Context = {
  root: string
  point: Point
  files: string[]
  allFiles: string[]
  added: ReadonlySet<string>
  commitMessage?: string
  size: (path: string) => number
  read: (path: string) => Buffer | undefined
  git: (args: string[], input?: string) => string
  noCache?: boolean
  qualityPhase?: (phase: { name: string; durationMs: number; cached?: number }) => void
}
export type Check = {
  id: string
  mode: 'block' | 'ratchet' | 'warn'
  scope: 'files' | 'commit'
  points: Point[]
  metrics?: readonly string[]
  run: (context: Context) => Finding[] | Promise<Finding[]>
}
