import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { appliedPlatformPath, type AppliedPlatformBinding } from './applied-platform.ts'
import { workspaceLocalPath } from './paths.ts'

const modelFields = ['DEEPSEEK_API_KEY', 'LOCAL_LLM_BASE_URL', 'LOCAL_LLM_API_KEY', 'XIAOMI_TOKEN_PLAN_CN_API_KEY'] as const
const shellExec = 'if [ "$1" = 1 ]; then PWD="$2"; export PWD; else unset PWD; fi\nshift 2\nexec "$@"'
export const platformUpdateControllerKey = 'HEP_PLATFORM_UPDATE_CONTROLLER_UNIT'

export function systemdUserEnvironment(env = process.env, uid = process.getuid?.()) {
  if (uid === undefined) return env
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${uid}`
  return { ...env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtime}/bus` }
}

type NativeRuntime = { dshEntry: string } & (
  { binding: Pick<AppliedPlatformBinding, 'extensions' | 'dataExtensionGeneration'> }
  | { outputs: { id: string; output: string }[] }
)

export type RuntimeRequest = {
  programRoot: string
  dataRoot: string
  home: string
  python: string
  managerRoot: string
  businessRoot: string
  applied: boolean
  native?: NativeRuntime
}

function readModelCredentials(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return
  let decoded: unknown
  try {
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
    decoded = JSON.parse(source)
  } catch {
    throw new Error('无法读取本地模型凭据 JSON 文件。')
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('本地模型凭据必须是 JSON 字段映射。')
  }
  return decoded as Record<string, unknown>
}

function addModelCredentials(dataRoot: string, environment: NodeJS.ProcessEnv) {
  const credentials = readModelCredentials(workspaceLocalPath(dataRoot, 'credentials', 'models.llm-api-key'))
  if (!credentials) return
  for (const key of modelFields) {
    if (!Object.hasOwn(credentials, key) || Object.hasOwn(environment, key)) continue
    const value = credentials[key]
    if (typeof value !== 'string' || value.includes('\0') || !/[^\p{White_Space}\u001c-\u001f]/u.test(value)) {
      throw new Error(`本地模型凭据字段 ${key} 必须是非空字符串。`)
    }
    environment[key] = value
  }
}

function addNativeEnvironment(home: string, native: NativeRuntime, environment: NodeJS.ProcessEnv) {
  const bindings = 'binding' in native ? native.binding : undefined
  const extensions = 'outputs' in native
    ? native.outputs.map(({ id, output }) => ({ id, name: join(output, 'plugin.js'), disabled: false }))
    : native.binding.extensions
  environment.DSH_AGENTS_HOME ??= workspaceLocalPath(home, 'shared-agents')
  environment.HARNESS_MANAGER_EXTENSIONS = JSON.stringify(extensions)
  environment.HARNESS_DSH_ENTRY = native.dshEntry
  delete environment.HARNESS_DATA_EXTENSION_GENERATION
  if (bindings?.dataExtensionGeneration) environment.HARNESS_DATA_EXTENSION_GENERATION = bindings.dataExtensionGeneration
}

export function runtimeEnvironment(request: RuntimeRequest, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { programRoot, dataRoot, home, python, managerRoot, businessRoot, applied, native } = request
  const environment = { ...inherited }
  addModelCredentials(dataRoot, environment)
  Object.assign(environment, {
    DSH_HOME: home,
    HARNESS_ASSET_ROOT: dataRoot,
    HARNESS_PROGRAM_ROOT: programRoot,
    HARNESS_BUSINESS_AGENTS_ROOT: businessRoot,
    HARNESS_MANAGER_WORKSPACE_ROOT: managerRoot,
    HARNESS_PYTHON: python,
    HARNESS_SITES_CONFIG: applied ? appliedPlatformPath(programRoot) : join(dataRoot, 'config/sites.json'),
  })
  if (native) addNativeEnvironment(home, native, environment)
  return environment
}

export function executablePath(command: string, environment: NodeJS.ProcessEnv) {
  const candidates = command.includes('/') ? [command]
    : (environment.PATH ?? '/bin:/usr/bin').split(delimiter).map(directory => resolve(directory, command))
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return isAbsolute(candidate) ? candidate : process.cwd() + '/' + candidate
    } catch { }
  }
  throw new Error(`无法执行平台运行命令：${command}`)
}

export function execRuntimeCommand(executable: string, args: string[], environment: NodeJS.ProcessEnv): never {
  if (!process.execve) throw new Error('平台运行命令需要支持 process.execve 的项目 Node.js。')
  const path = executablePath(executable, environment)
  const shell = executablePath('/bin/sh', environment)
  try {
    const pwd = environment.PWD
    return process.execve(shell, [shell, '-c', shellExec, 'hep-runtime', pwd === undefined ? '0' : '1', pwd ?? '', path, ...args], environment)
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw new Error(`无法执行平台运行命令：${path}${code ? `（${code}）` : ''}`)
  }
}

if (import.meta.main) {
  let exitCode = 78
  try {
    const [request, executable, ...args] = process.argv.slice(2)
    if (!request || !executable) throw new Error('缺少运行环境参数或命令。')
    const environment = runtimeEnvironment(JSON.parse(request) as RuntimeRequest)
    exitCode = 126
    execRuntimeCommand(executable, args, environment)
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = exitCode
  }
}
