import { parseArgs } from 'node:util'
import { defaultProgramRoot } from '../../packages/host/hep-context/contracts/paths.ts'
import { loadEnvironment } from '../../packages/host/hep-context/contracts/environment.ts'
import { DEFAULT_PLATFORM_PORT } from '../../packages/host/hep-context/contracts/environment-schema.ts'
import { isListenIPv4 } from '../../packages/host/hep-context/contracts/listen-address.ts'
import { LauncherExit, startManager, type StartOptions } from '../../packages/tooling/hep-deploy/manager-launch.mts'

function parseStartOptions(programRoot: string, args: string[]): StartOptions {
  const { values } = parseArgs({ args, options: {
    host: { type: 'string' }, port: { type: 'string' }, 'public-url': { type: 'string' },
    applied: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
  } })
  const host = values.host
  if (host !== undefined && !isListenIPv4(host)) {
    throw new LauncherExit(2, '监听地址必须是 IPv4 地址，例如 0.0.0.0、192.168.1.10 或 127.0.0.1。')
  }
  const supplied = values.port ?? loadEnvironment({ root: programRoot }).HEP_PLATFORM_PORT?.value ?? DEFAULT_PLATFORM_PORT
  const port = Number(supplied)
  if ((typeof supplied === 'string' && !/^[+-]?[0-9]+$/.test(supplied.trim())) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LauncherExit(2, '端口必须是 1 至 65535 的整数。')
  }
  return { host, port, publicUrl: values['public-url'], applied: values.applied === true, dryRun: values['dry-run'] === true }
}

if (import.meta.main) {
  try {
    const programRoot = defaultProgramRoot()
    const result = await startManager(programRoot, parseStartOptions(programRoot, process.argv.slice(2)))
    if (result) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message) process.stderr.write(`dsh-platform: ${message}\n`)
    process.exitCode = error instanceof LauncherExit ? error.exitCode : 78
  }
}
