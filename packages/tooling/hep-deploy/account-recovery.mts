import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { readPlatformAccountFile, recoverPlatformAdministrator } from '../../host/hep-context/contracts/platform-account-store.ts'
import { databaseUrlFile } from '../../host/hep-persistence-postgres/contracts/postgres-store.ts'
import { recordWorkspaceAudit } from '../../host/hep-persistence-postgres/contracts/audit.ts'

async function capturePassword() {
  if (!process.stdin.isTTY) throw new Error('请在部署主机的交互式终端中输入新密码')
  const output = new Writable({ write(_data, _encoding, done) { done() } })
  const input = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 })
  async function read(label: string) {
    process.stderr.write(label + '\n')
    return input.question('')
  }
  try {
    const first = await read('输入新密码（输入内容不显示）')
    if (first !== await read('再次输入新密码')) throw new Error('两次输入的新密码不同')
    return first
  } finally { input.close() }
}

export async function accountRecoveryCommand(root: string, username: string | undefined, programRoot: string) {
  if (!username) throw new Error('请用 --username 指定要恢复的管理员账号')
  const { legacy, managed } = readPlatformAccountFile(root)
  const account = managed?.accounts.find(item => item.username === username)
  const existing = legacy?.some(item => item.username === username) || Boolean(account?.verifier || account?.legacyPassword)
  const file = databaseUrlFile(programRoot)
  if (existing && !file) throw new Error('管理员改密需要配置平台 PostgreSQL 审计连接')
  const password = await capturePassword()
  const audit = (outcome: string) => file ? recordWorkspaceAudit(root, file, {
    actor: 'local-operator', action: 'account/local-recovery', objectKind: 'platform-account', objectId: username, outcome,
  }) : undefined
  await audit('requested')
  try { recoverPlatformAdministrator(root, username, password) }
  catch (error) { await audit('rejected'); throw error }
  await audit('completed')
  console.log(JSON.stringify({ username, status: 'ready' }))
  return 0
}
