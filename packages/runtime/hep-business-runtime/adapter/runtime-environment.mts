import { readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'

const secret = process.env.HEP_RUNTIME_ENVIRONMENT_FILE ?? '/run/secrets/hep_runtime_environment'
let environment
try {
  environment = JSON.parse(readFileSync(secret, 'utf8'))
  if (!environment || Array.isArray(environment) || typeof environment !== 'object'
    || Object.entries(environment).some(([name, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
      || typeof value !== 'string' || value.includes('\0'))) {
    throw new Error('invalid environment')
  }
} catch {
  throw new Error('无法读取实例运行环境 secret')
}

const args = process.argv.slice(2)
if (process.env.HEP_RUNTIME_BIND_BRIDGE === '1') {
  // DSH Web 只接受具体的本机地址，Docker 在启动容器时分配该地址。
  const host = Object.values(networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal)?.address
  if (!host) throw new Error('独立 Web 容器缺少可用的 bridge IPv4 地址')
  args.push('--host', host)
}
// 编排已绑定的 HOME、任务工作区和暂存路径优先于业务环境文件。
const runtime = { ...process.env, ...environment }
const pluginRelease = 'HEP_STANDALONE_PLUGIN_RELEASE'
delete runtime[pluginRelease]
for (const name of ['HOME', 'DSH_HOME', 'DSH_WORKSPACE_PATH', 'DSH_PERMISSION_MODE', 'TMPDIR', 'TMP', 'TEMP', 'XDG_CACHE_HOME', pluginRelease]) {
  const value = process.env[name]
  if (value !== undefined) runtime[name] = value
}
// DSH 加载项目 .env 时只填充缺失的值，空串同样保留宿主的路由决定。
for (const name of ['DSH_HEP_WEB_BASE_PATH', 'HARNESS_BUSINESS_AGENT_ID', 'HARNESS_BUSINESS_INSTANCE_ID', 'HARNESS_SITES_CONFIG']) {
  runtime[name] = process.env[name] ?? ''
}
process.execve(process.execPath, [process.execPath, ...args], runtime)
