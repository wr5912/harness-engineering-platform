import { defaultProgramRoot, userHome, workspaceScratchDirectory } from '../../packages/host/hep-context/contracts/paths.ts'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { checkListenPort, defaultListenIPv4 } from '../../packages/host/hep-context/contracts/listen-address.ts'
import { requireBootstrapNode } from '../../packages/tooling/hep-deploy/bootstrap-preflight.mts'

const unfinished = '初始化未完成；未启动平台，已创建的数据会保留供下次接续。'

function selectedResult(resultFile: string) {
  let result: { root?: unknown; repositoryDraftRevision?: unknown } | null
  try { result = JSON.parse(readFileSync(resultFile, 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(unfinished)
    throw new Error('初始化返回的数据根无效。')
  }
  if (typeof result?.root !== 'string' || !isAbsolute(result.root)) throw new Error('初始化返回的数据根无效。')
  return { root: result.root, repositoryDraftRevision: result.repositoryDraftRevision }
}

type BootstrapRequest = { root: string; host: string; port: number; programRoot: string; receiptFd: number; installationRepositories: boolean }

async function initialize({ root, host, port, programRoot, receiptFd, installationRepositories }: BootstrapRequest) {
  requireBootstrapNode()
  if (!Number.isSafeInteger(receiptFd) || receiptFd <= 2) throw new Error('初始化回执通道无效。')
  await checkListenPort(host, port)
  const accessHost = host === '0.0.0.0' ? (installationRepositories ? '127.0.0.1' : defaultListenIPv4()) : host
  const token = randomBytes(32).toString('base64url')
  const accessUrl = `http://${accessHost}:${port}/hep/?bootstrap=${token}`
  const scratchOwner = installationRepositories ? userHome() : defaultProgramRoot()
  const directory = mkdtempSync(join(workspaceScratchDirectory(scratchOwner, 'work'), 'operation-platform-initialize-'))
  let interrupted = false
  let app: Awaited<ReturnType<typeof import('../../packages/tooling/hep-deploy/bootstrap/server.mts').createBootstrapServer>> | undefined
  const stop = () => { interrupted = true; void app?.close() }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  if (installationRepositories) {
    process.stdin.once('end', stop)
    process.stdin.resume()
  }
  try {
    const resultFile = join(directory, 'result.json')
    const accessFile = join(directory, 'access-url')
    writeFileSync(accessFile, accessUrl + '\n', { mode: 0o600, flag: 'wx' })
    const { createBootstrapServer } = await import('../../packages/tooling/hep-deploy/bootstrap/server.mts')
    if (interrupted) throw new Error(unfinished)
    app = await createBootstrapServer({ root, host, port, token, resultFile, programRoot, installationRepositories })
    const closed = once(app.server, 'close')
    if (interrupted) stop()
    else {
      console.log(installationRepositories ? '请为新安装核对 Git 仓库地址。' : '平台数据工作区尚未就绪，已进入初始化引导。')
      console.log(process.stdout.isTTY ? `一次性初始化入口：${accessUrl}` :
        `一次性初始化入口已保存到仅当前用户可读的文件：${accessFile}`)
      console.log(`初始化页面：${app.url}；请使用启动器给出的一次性访问入口`)
    }
    await closed
    if (interrupted) throw new Error(unfinished)
    writeFileSync(receiptFd, JSON.stringify(selectedResult(resultFile)) + '\n')
  } finally {
    process.removeListener('SIGTERM', stop)
    process.removeListener('SIGINT', stop)
    if (installationRepositories) {
      process.stdin.removeListener('end', stop)
      process.stdin.destroy()
    }
    rmSync(directory, { recursive: true, force: true })
  }
}

async function main([action, root, host, port, ...args]: string[]) {
  if (root && host && port && (action === 'initialize' || action === 'configure-repositories') && args.length === 2) {
    const [programRoot, fd] = args
    return initialize({ root, host, port: Number(port), programRoot, receiptFd: Number(fd),
      installationRepositories: action === 'configure-repositories' })
  }
  throw new Error('用法：manager-initialize.mts initialize ROOT HOST PORT PROGRAM_ROOT FD')
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`dsh-platform: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 78
  }
}
