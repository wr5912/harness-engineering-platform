import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { parse } from 'yaml'
import { imageBuildFingerprint, imageInputDigests } from '../../packages/runtime/hep-business-runtime/adapter/image-identity.mts'
import { sharedRuntimeDeploymentErrors } from '../../packages/tooling/hep-deploy/deployment-environment.mts'
import type { Check, Context, Finding } from './types.mts'

const adapter = 'packages/runtime/hep-business-runtime/adapter/'
const dockerfile = adapter + 'Dockerfile'
const buildScript = adapter + 'build-image.sh'
const npmLockPath = adapter + 'standalone-deps/package-lock.json'
const deployConfig = 'config/deployment.yaml'
const dependencyContracts = [adapter + 'standard-dependencies.mts', 'packages/tooling/hep-deploy/agent/dependencies.mts']
const copyStage = /^(?:dsh_source|build|native-system)$/

function inspectRecipe(text: string) {
  const instructions = text.split(/\r?\n/).filter(line => !/^\s*#/.test(line)).join('\n').replace(/\\\r?\n/g, ' ')
  const stages = [...instructions.matchAll(/^\s*FROM\s+([^\n]+)$/gmi)].map(match => match[1].trim())
  const local = new Set(['Dockerfile'])
  for (const [, line] of instructions.matchAll(/^\s*COPY\s+([^\n]+)$/gmi)) {
    const words = line.trim().split(/\s+/)
    if (words[0].startsWith('--from=') && copyStage.test(words[0].slice(7))) continue
    const sources = words.slice(0, -1).filter(word => !word.startsWith('--chmod='))
    for (const name of sources) local.add(name)
  }
  const mounts = [...instructions.matchAll(/^\s*RUN\s+((?:--\S+\s+)+)/gmi)]
    .flatMap(([, flags]) => [...flags.matchAll(/--mount=([^\s]+)/g)].map(([, value]) => value.split(',')))
  const inputs = mounts.filter(options => !options.includes('type=cache'))
  for (const options of inputs) local.add(options.find(value => /^(?:source|src)=/.test(value))?.split('=')[1] ?? '.')
  return { instructions, stages, local: [...local].sort(), mounts, inputs }
}

// 固定经审阅的构建上下文和间接执行入口。其余源码不参与镜像锁。
function verifyInputs(inputs: Record<string, string>, read: Context['read']): Finding[] {
  const lockFile = 'scripts/check/standard-runtime-inputs.json'
  const expected = JSON.parse(read(lockFile)?.toString('utf8') ?? '{}')
  const actual = { ...inputs }
  for (const name of ['build-image.sh', 'image-identity.mts', 'build-download-preflight.sh', 'build-download-preflight.mts']) {
    const script = read(adapter + name)
    if (!script) throw Error('缺少标准 Runtime 构建脚本：' + name)
    actual[name] = 'sha256:' + createHash('sha256').update(script).digest('hex')
  }
  const paths = new Set([...Object.keys(expected), ...Object.keys(actual)])
  const findings = [...paths].filter(name => expected[name] !== actual[name]).map(name => ({
    path: adapter + name, message: `标准 Runtime 安装或下载输入与 ${lockFile} 不符，须复核来源与内容摘要`,
  }))
  const npmLock = JSON.parse(read(npmLockPath)!.toString('utf8')) as { packages: Record<string, { resolved?: string }> }
  for (const [path, pkg] of Object.entries(npmLock.packages)) {
    if (path && !pkg.resolved?.startsWith('https://registry.npmjs.org/')) {
      findings.push({ path: npmLockPath, message: `标准 Runtime 的 npm 锁须使用官方源地址，才能由部署配置选择实际下载源（${path}）` })
    }
  }
  return findings
}

function lockedInstall(instructions: string) {
  const installs = instructions.split('\n').filter(line => /\bapt-get\s+.*\binstall -y\b/.test(line))
  const actions = [...instructions.matchAll(/\b(p?npm|pip\d*|yarn|bun|apt(?:-get)?|curl|wget|npx|corepack)\s+(?:install|i|prepare|add|ci|dlx|exec|download)\b|\b(?:wget|curl|npx)\s/g)]
  if (actions.map(match => match[0]).join('|') !== 'corepack prepare|pnpm install|npm ci|pip install') return false
  return installs.length === 2 && installs.every(line =>
    /apt-get\s+.*\bupdate\b.*sha256sum -c \/tmp\/debian\.sha256.*apt-get\s+.*\binstall -y\b/.test(line))
    && /\bpnpm install --frozen-lockfile\b/.test(instructions)
    && /\bnpm ci --omit=dev\b/.test(instructions)
    && /\bpip install [^\n]+--require-hashes -r requirements\.txt\b/.test(instructions)
    && !/--allow-unauthenticated|AllowInsecureRepositories/i.test(instructions)
}

function checkImageRecipe(root: string, read: Context['read']): Finding[] {
  const { instructions, stages, local, mounts, inputs } = inspectRecipe(read(dockerfile)?.toString('utf8') ?? '')
  const builder = read(buildScript)?.toString('utf8') ?? ''
  const issues: Finding[] = []
  const unknownCopyStage = [...instructions.matchAll(/--from=(\S+)/g)].some(match => !copyStage.test(match[1]))
  if (stages.join('\n') !== ['${DSH_NODE_BASE} AS build', 'build AS native-system', '${DSH_NODE_BASE} AS runtime'].join('\n')
    || /^\s*(?:ADD|ONBUILD)\s|io\.hep\.runtime-role|<</mi.test(instructions) || unknownCopyStage
    || mounts.some(options => options.some(value => value.startsWith('from=')))
    || inputs.some(options => !options.includes('type=bind') || !options.includes('ro'))) {
    issues.push({ path: dockerfile, message: '标准 Runtime 仅允许一个最终目标，构建输入来自锁定的 DSH 和本地依赖配方' })
  }
  if (!lockedInstall(instructions)) {
    issues.push({ path: dockerfile, message: '标准 Runtime 须在安装前校验 Debian 签名索引摘要，并按锁定的 pnpm、npm 与 Python 依赖安装' })
  }
  if (!builder.includes('--stage-context "$task_context"') || !builder.includes('"$task_context/Dockerfile"') ||
      /--target\b|--runtime-role\b|--build-context\s+(?!"dsh_source=)/.test(builder)) {
    issues.push({ path: buildScript, message: '标准 Runtime 构建只接受固定依赖上下文和锁定的 DSH 源码' })
  }
  for (const path of dependencyContracts) {
    const content = read(path)?.toString('utf8')
    if (!content || /\bRuntimeRole\b|runtime-role|\brole\s*(?:\?|:|===)/.test(content)) {
      issues.push({ path, message: '标准 Runtime 的依赖锁和依赖校验须由托管与独立入口共用' })
    }
  }
  try {
    const inputs = imageInputDigests(join(root, adapter), name => {
      const bytes = read(adapter + name)
      if (!bytes) throw new Error('缺少标准 Runtime 构建输入：' + name)
      return bytes
    })
    issues.push(...verifyInputs(inputs, read))
    if (local.join('\n') !== Object.keys(inputs).sort().join('\n')) {
      issues.push({ path: dockerfile, message: '指纹文件须与实际 COPY 和挂载的构建输入一致' })
    }
    const lock = JSON.parse(read(adapter + 'source.lock.json')?.toString('utf8') ?? '{}')
    const reference = imageBuildFingerprint(lock, 'linux/amd64', inputs)
    const unrelated = { ...lock, repository: 'transport-only', local_image_tag: 'different-tag',
      runtime_role: 'managed', profile: 'web', workspace: '.hep', web_assets: 'other-output' }
    if (reference !== imageBuildFingerprint(unrelated, 'linux/amd64', inputs)) {
      issues.push({ path: adapter + 'image-identity.mts', message: '镜像指纹受宿主、装配角色或来源展示字段影响' })
    }
  } catch (error) {
    issues.push({ path: dockerfile, message: (error as Error).message })
  }
  return issues
}

export const standardRuntimeCheck: Check = {
  id: 'C-DEP-07', mode: 'block', scope: 'files', points: ['H', 'L', 'B'],
  run({ root, read }) {
    if (read(dockerfile) || read(buildScript)) return checkImageRecipe(root, read)
    try {
      const config = read(deployConfig)
      if (!config) return [{ path: deployConfig, message: '缺少共享标准 Runtime 的部署配置' }]
      return sharedRuntimeDeploymentErrors(parse(config.toString('utf8'))).map(message => ({ path: deployConfig, message }))
    } catch (error) {
      return [{ path: deployConfig, message: (error as Error).message }]
    }
  },
}
