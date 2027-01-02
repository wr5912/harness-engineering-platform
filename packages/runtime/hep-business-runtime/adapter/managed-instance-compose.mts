import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { followCompose } from './instance-execution.mts'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'
import { managedInstanceEnvironment } from './managed-instance-environment.mts'
import { acquireExistingManagedSdkLock, acquireManagedInstanceLifecycleLock } from './managed-instance-host-lock.mts'
import { managedInstanceDirectory, managedInstanceTarget, ownedComposeRows } from './managed-instance-target.mts'
import { runCancellableProcess } from './scenario-analysis-process.mts'
import { readDshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'

const execute = promisify(execFile)
const program = resolve(import.meta.dirname, '../../../..')
const help = '用法：hep instance compose <实例> -- <Compose 子命令和参数>'
const launches = new Set(['up', 'run', 'create', 'watch'])
const existing = new Set(['start', 'restart', 'up', 'watch'])
const lifecycle = new Set([...launches, ...existing, 'down', 'kill', 'pause', 'rm', 'scale', 'stop', 'unpause'])
const immutableImage = /^sha256:[0-9a-f]{64}$/
const ownershipFormat = '{"ID":{{json .ID}},"ConfigFiles":{{json (.Label "com.docker.compose.project.config_files")}},"WorkingDir":{{json (.Label "com.docker.compose.project.working_dir")}}}'
const scopeOptions = new Set(['--file', '--project-name', '--project-directory', '--env-file',
  '--host', '--context', '--config', '--tls', '--tlscacert', '--tlscert', '--tlskey', '--tlsverify'])
const commandOptionsWithValue = new Set(['-e', '--env', '--env-from-file', '-u', '--user', '-w', '--workdir', '--index', '--entrypoint',
  '--name', '-l', '--label', '--cap-add', '--cap-drop', '-v', '--volume', '-p', '--publish', '--pull'])
type Target = Awaited<ReturnType<typeof managedInstanceTarget>>

function registeredScopeOption(action: string, token: string, option: string) {
  if (scopeOptions.has(option)) return true
  if (/^-([euwlv])\S+/.test(token)) return false
  if (/^-[^-]*H/.test(token)) return true
  if (/^-[^-]*f/.test(token) && !['logs', 'rm'].includes(action)) return true
  return /^-[^-]*p/.test(token) && !['port', 'run'].includes(action)
}

function validateArguments(action: string, args: string[]) {
  const runsCommand = action === 'exec' || action === 'run'
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === '--' || runsCommand && !argument.startsWith('-')) return
    const [option, value] = argument.split('=', 2)
    if (registeredScopeOption(action, argument, option)) throw new Error('Compose 子命令不能改变已登记的 Docker 连接、项目、文件或环境文件')
    if (launches.has(action) && (option === '--build' && value !== 'false' || option === '--pull' && (value ?? args[index + 1]) !== 'never')) {
      throw new Error('托管实例只允许启动已核对的本机镜像')
    }
    if (runsCommand && value === undefined && commandOptionsWithValue.has(option)) index++
  }
}

async function docker(args: string[], signal: AbortSignal) {
  return execute('docker', args, { signal, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024, env: composeProcessEnvironment() })
}

async function selectedImage(reference: string | undefined, signal: AbortSignal) {
  if (!reference || reference.startsWith('-')) throw new Error('没有可执行的 Runtime 镜像引用；请选择或导入镜像')
  try {
    const output = await docker(['image', 'inspect', reference, '--format', '{{json .}}'], signal)
    const imageId: unknown = JSON.parse(output.stdout)?.Id
    if (typeof imageId === 'string' && immutableImage.test(imageId) && (!immutableImage.test(reference) || imageId === reference)) return imageId
  } catch {
    signal.throwIfAborted()
  }
  throw new Error('无法确认所选标准 Runtime 镜像的不可变 ID')
}

async function existingImage(target: Target, signal: AbortSignal) {
  try {
    const result = await docker(['ps', '-a', '--filter', 'label=com.docker.compose.project=' + target.project,
      '--filter', 'label=com.docker.compose.service=dsh', '--format', ownershipFormat], signal)
    const rows = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    if (!rows.length) return undefined
    if (rows.length === 1 && /^[a-f0-9]{12,64}$/.test(rows[0]?.ID) && ownedComposeRows(rows, target.file, target.dataRoot, target.legacyRoots)) {
      const result = await docker(['inspect', '--format', '{{.Image}}', rows[0].ID], signal)
      const id = result.stdout.trim()
      if (immutableImage.test(id)) return id
    }
  } catch {
    signal.throwIfAborted()
  }
  throw new Error(`无法确认实例 ${target.name} 的现有容器镜像`)
}

async function verifyVersion(imageId: string, signal: AbortSignal) {
  const version = readDshSourceLock(program).cli_version
  if (typeof version !== 'string') throw new Error('无法读取锁定的 DSH 版本')
  const args = [process.execPath, join(import.meta.dirname, 'dsh-dev.mts'), '--check-runtime-image', imageId, version, 'cli']
  const result = await runCancellableProcess(args, { signal, timeout: 130, env: composeProcessEnvironment() }).catch(error => {
    signal.throwIfAborted()
    const detail = (error as { stderr?: string }).stderr?.trim() || 'Runtime 镜像启动校验失败：无法确认'
    throw new Error(redactInstanceText(detail).slice(-2200))
  })
  if (result.returncode !== 0) {
    const detail = (result.stderr || result.stdout).trim() || 'Runtime 镜像启动校验失败：无法确认'
    throw new Error(redactInstanceText(detail).slice(-2200))
  }
}

async function dispatchCompose(target: Target, action: string, argv: string[], signal: AbortSignal) {
  const environment = managedInstanceEnvironment(program, target)
  if (launches.has(action)) {
    const imageId = await selectedImage(environment.DSH_IMAGE_TAG, signal)
    await verifyVersion(imageId, signal)
    environment.DSH_IMAGE_TAG = imageId
  }
  if (existing.has(action)) {
    const imageId = await existingImage(target, signal)
    if (imageId && (!launches.has(action) || imageId !== environment.DSH_IMAGE_TAG)) await verifyVersion(imageId, signal)
  }
  signal.throwIfAborted()
  return followCompose({ ...target, environment }, argv, { interactive: true })
}

async function composeInstance(dataRoot: string, name: string, argv: string[], signal: AbortSignal) {
  const [action, ...args] = argv
  if (!action || !/^[a-z][a-z-]*$/.test(action)) throw new Error(help)
  validateArguments(action, args)
  const release = lifecycle.has(action)
    ? await acquireManagedInstanceLifecycleLock(dataRoot, managedInstanceDirectory(dataRoot, name), 120_000, signal)
    : undefined
  try {
    const target = await managedInstanceTarget(program, dataRoot, name, signal)
    const releaseSdk = release && target.manifest.profile === 'sdk' ? acquireExistingManagedSdkLock(target.directory) : undefined
    try { return await dispatchCompose(target, action, argv, signal) }
    finally { releaseSdk?.() }
  } finally { release?.() }
}

function composeArguments(argv: string[]) {
  const { repo, args: [name, ...args] } = managedInstanceCommandArgs(argv, 'compose', help)
  if (name === '-h' || name === '--help') return null
  if (!name || name.startsWith('-')) throw new Error(help)
  return { repo, name, args: args[0] === '--' ? args.slice(1) : args }
}

if (import.meta.main) await runManagedInstanceCli({
  help,
  parse: composeArguments,
  execute: (dataRoot, options, signal) => composeInstance(dataRoot, options.name, options.args, signal),
})
