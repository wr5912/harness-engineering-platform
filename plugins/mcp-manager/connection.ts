/** 只提示无法发起连接的结构性缺口；OpenAPI 凭据是可选项，缺失时先尝试匿名访问。 */
export function connectionIssue(server: any): string | undefined {
  if (server.platformComposition) return
  if (server.specUrl) {
    if (server.authType === 'login' && (!server.loginUrl || !server.loginUsername || !server.loginPassword || !server.loginTokenPath)) return '登录授权信息待补充'
  } else {
    if (!server.url) return 'MCP 地址待补充'
    if (server.headers?.some((header: any) => !header.value)) return '请求 Header 凭据待补充'
  }
}

export function assertConnectionReady(server: any): void {
  const issue = connectionIssue(server)
  if (issue) throw new Error(`${server.id}: ${issue}，请在 MCP 管理中补全并保存`)
}
