import { readFileSync } from 'node:fs'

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

process.execve(process.execPath, [process.execPath, ...process.argv.slice(2)], { ...process.env, ...environment })
