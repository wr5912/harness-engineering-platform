export type LayoutIssue = { code: string; path: string; message: string }

export class DirectoryLayoutError extends Error {
  readonly issues: LayoutIssue[]

  constructor(issues: LayoutIssue[]) {
    super(issues.map(issue => `${issue.path}：${issue.message}`).join('\n'))
    this.name = 'DirectoryLayoutError'
    this.issues = issues
  }
}

export function failLayout(code: string, path: string, message: string): never {
  throw new DirectoryLayoutError([{ code, path, message }])
}
