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
process.execve(process.execPath, [process.execPath, ...args], { ...process.env, ...environment })
