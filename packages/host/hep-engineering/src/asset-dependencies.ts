import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { assetDependencyFailure, readAssetDependencyDeclarations, runtimeNodeDependencyNames, type PreparedAssetDependencies } from '@harness-engineering-platform/hep-assets/dependency-declarations'
import { candidateDigest } from '@harness-engineering-platform/hep-assets/candidate-files'
import { assetDependencySource, type AssetDependencyCandidate } from '@harness-engineering-platform/hep-assets/source'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { runDockerProbe } from '@harness-engineering-platform/hep-context/docker-probe'
import { pythonDependencyQuery, readRuntimeDependencyProbeReceipt, runtimeProbeCommand, standardDependencies, verifyPythonDependencyObservations } from '@harness-engineering-platform/hep-deploy/standard-dependencies'
import { run } from '@harness-engineering-platform/hep-deploy/fsutil'

type Body = Record<string, any>
export type { DependencyTarget, DependencyMount, PreparedAssetDependencies } from '@harness-engineering-platform/hep-assets/dependency-declarations'
export type AssetCommand = (command: string, args: string[], options: { cwd?: string; signal?: AbortSignal; timeout?: number }) => Promise<string>
class DependencyError extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}
export const assetCommand: AssetCommand = (command, args, options) => new Promise((done, fail) => {
  const child = spawn(command, args, { cwd: options.cwd, signal: options.signal, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1' } })
  let output = '', size = 0, stopped: string | undefined
  const collect = (chunk: Buffer) => { size += chunk.length; if (size > 4 * 1024 * 1024) { stopped ??= '输出超过 4 MiB 上限'; child.kill('SIGKILL') } else output += chunk.toString() }
  child.stdout.on('data', collect); child.stderr.on('data', collect)
  const timeout = options.timeout ?? 180_000
  const timer = setTimeout(() => { stopped ??= `超时（${timeout / 1000} 秒）`; child.kill('SIGKILL') }, timeout)
  child.on('error', error => { clearTimeout(timer); fail(error) })
  child.on('close', (code, signal) => { clearTimeout(timer); code === 0 && !stopped ? done(output.trim()) : fail(new DependencyError('dependency_pending', `${command} 依赖准备未完成（${stopped ?? (signal ? `进程被 ${signal} 终止` : `退出码 ${code}`)}），请核对目标环境、包版本和网络后重试`)) })
})
export function resolvePreparedAssetDependencies(assetRoot: string, experimentId: string, expected: { image_id?: string; runtime?: boolean } = {}, runtimeCandidate?: AssetDependencyCandidate): PreparedAssetDependencies {
  try {
    const source = assetDependencySource(assetRoot, experimentId, runtimeCandidate)
    const selection = readAssetDependencyDeclarations(source.candidate, source.rootExclusions)
    if (!selection) return { status: 'ready', reasons: [], mounts: [], environment: {} }
    const { entries: declared, receipt } = selection
    const required = declared.filter(item => !item.optionalPlugin)
    const root = programRoot()
    if (expected.image_id) {
      const node = Object.fromEntries(required.filter(item => item.manifest).map(({ path, manifest }) =>
        [path, Object.fromEntries(runtimeNodeDependencyNames(manifest).filter(name => !Object.hasOwn(manifest.optionalDependencies ?? {}, name))
          .map(name => [name, manifest.dependencies?.[name] ?? manifest.peerDependencies?.[name]]))]))
      const python = [...new Set(required.flatMap(item => item.requirements))]
      checkImageDependencies(root, assetRoot, expected.image_id, node, python)
    }
    const standard = expected.runtime ? undefined : standardDependencies(root)
    const missing = standard ? required.flatMap(item => (item.manifest
      ? standard.node(item.manifest, runtimeNodeDependencyNames(item.manifest))
      : standard.python(item.requirements)).map(name => `${item.path}: ${name}`)) : []
    return { status: missing.length ? 'pending' : 'ready',
      reasons: missing.length ? [`标准 Runtime 镜像尚未包含兼容依赖：${missing.join('、')}；请更新平台 Runtime 依赖锁并重建共享标准镜像`] : [],
      mounts: [], environment: {}, receipt }
  } catch (error) { return { status: 'pending', reasons: [assetDependencyFailure(experimentId, error)], mounts: [], environment: {} } }
}

function checkImageDependencies(root: string, dataRoot: string, imageId: string, node: Record<string, Record<string, unknown>>, python: string[]) {
  if (!python.length && Object.values(node).every(deps => !Object.keys(deps).length)) return
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error('Runtime 镜像缺少有效的不可变 Image ID')
  const adapter = join(root, 'packages/runtime/hep-business-runtime/adapter')
  const output = runDockerProbe(dataRoot, ['--pull', 'never', '--interactive', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--env', 'PYTHONDONTWRITEBYTECODE=1',
    '--mount', `type=bind,source=${adapter},target=/opt/dsh-adapter,readonly`,
    '--entrypoint', 'node', imageId, '--input-type=module', '-'], args => run('docker', args, { timeout: 120_000, input: `
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runtimeInstallationClosure } from '/opt/dsh-adapter/runtime-packages.mjs';
${runtimeProbeCommand}
const { satisfies } = createRequire('/opt/dsh/apps/cli/package.json')('semver');
const installed = runtimeInstallationClosure();
for (const [path, dependencies] of Object.entries(${JSON.stringify(node)})) {
  for (const [name, range] of Object.entries(dependencies)) {
    const directory = installed.get(name);
    const actual = directory && JSON.parse(readFileSync(directory + '/package.json', 'utf8')).version;
    if (!actual || !satisfies(actual, range, { includePrerelease: true })) {
      console.error(path + ': ' + name + '（要求 ' + range + '，实际 ' + (actual || '缺失') + '）');
      process.exit(1);
    }
  }
}
${pythonDependencyQuery(python)}
console.log(JSON.stringify({ pythonObservations }));
` }))
  if (python.length) verifyPythonDependencyObservations(python, readRuntimeDependencyProbeReceipt(output).pythonObservations)
}

export function createAssetDependenciesHandler(assetRoot: string, _options: { command?: AssetCommand } = {}) {
  return async (body: Body, signal?: AbortSignal) => {
    try {
      signal?.throwIfAborted()
      const source = assetDependencySource(assetRoot, body.experiment_id)
      if (body.expected_candidate_sha256 && body.expected_candidate_sha256 !== candidateDigest(source.candidate, source.rootExclusions)) {
        return { ok: false as const, error: { code: 'conflict', message: 'Harness 已变化，请重新读取依赖声明' } }
      }
      const dependencies = resolvePreparedAssetDependencies(assetRoot, source.id)
      return dependencies.status === 'ready'
        ? { ok: true as const, value: { experiment_id: source.id, ...dependencies } }
        : { ok: false as const, error: { code: 'dependency_pending', message: dependencies.reasons.join('；') } }
    } catch (error) { return { ok: false as const, error: { code: signal?.aborted ? 'aborted' : 'dependency_pending', message: signal?.aborted ? '依赖核对已取消' : error instanceof Error ? error.message : '无法读取业务依赖声明' } } }
  }
}
