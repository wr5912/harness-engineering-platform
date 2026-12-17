import { userInfo } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

export function installationHome() {
  const home = userInfo().homedir
  if (!isAbsolute(home)) throw new Error('无法确定安装账户的绝对主目录')
  return resolve(home)
}

export function standaloneInstallRoot(agentId: string, home = installationHome()) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(agentId)) throw new Error('独立包 manifest.json 缺少有效的 source.agentId')
  return join(home, 'standalone', agentId)
}
