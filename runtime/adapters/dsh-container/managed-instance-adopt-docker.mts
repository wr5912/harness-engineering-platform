import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { redactInstanceText } from '../../../packages/host/hep-context/contracts/redaction.ts'
import { composeProcessEnvironment } from '../../../packages/host/hep-context/contracts/docker-process-environment.ts'
import { adoptionImageId, adoptionObject } from './managed-instance-adopt-compose.mts'
import { managedInstanceContainers } from './managed-instance-stop.mts'
import { runCancellableProcess } from './scenario-analysis-process.mts'

const execute = promisify(execFile)
const probeTimeout = 10_000
const stoppedStates = new Set(['created', 'exited', 'dead'])
const dockerName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/
const containerId = /^[a-f0-9]{12,64}$/
type Target = Parameters<typeof managedInstanceContainers>[0]
type Container = NonNullable<Awaited<ReturnType<typeof managedInstanceContainers>>>[number]
type Copy = { source: string; target: string; image: string; labels: Record<string, string> }

export async function adoptionProbe(args: string[], signal: AbortSignal) {
  try {
    const { stdout } = await execute('docker', args, { signal, env: composeProcessEnvironment(), encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024, timeout: probeTimeout })
    return stdout.trim()
  } catch {
    signal.throwIfAborted()
    throw new Error(`Docker ${args[0]} 探测失败，不能确认旧 Compose 归属或迁移状态`)
  }
}

export async function adoptionContainers(target: Target, signal: AbortSignal) {
  const items = await managedInstanceContainers(target, signal, probeTimeout)
  if (!items || items.some(item => !stoppedStates.has(item.state) || !containerId.test(item.id))) {
    throw new Error(`实例 ${target.name} 必须先执行 hep instance stop ${target.name} 并确认已停止`)
  }
  return items
}

export async function assertAdoptionProjectUnused(project: string, signal: AbortSignal) {
  if (await adoptionProbe(['ps', '-a', '--filter', 'label=com.docker.compose.project=' + project, '--format', '{{.ID}}'], signal)) {
    throw new Error('目标 Compose 项目已经存在容器，未接管')
  }
}

export async function verifyAdoptionHome(source: string, target: string, image: unknown, containers: Container[], signal: AbortSignal) {
  if (typeof image !== 'string' || !adoptionImageId.test(image)) throw new Error('缺少旧实例的实际镜像 ID，不能离线复制 HOME')
  if (!dockerName.test(source) || !dockerName.test(target) || source === target) throw new Error('旧实例 HOME 卷名称无法核实')
  const dsh = containers.filter(item => item.service === 'dsh')
  if (dsh.length !== 1) throw new Error('停止的原容器无法证明旧 HOME 卷归属；停止迁移')
  const { id } = dsh[0]!
  const detail: unknown = JSON.parse(await adoptionProbe(['inspect', id, '--format', '{{json .}}'], signal))
  if (!adoptionObject(detail) || typeof detail.Id !== 'string' || !detail.Id.startsWith(id) || detail.Image !== image
    || !Array.isArray(detail.Mounts) || !detail.Mounts.some(mount => adoptionObject(mount)
      && mount.Type === 'volume' && mount.Name === source && mount.Destination === '/var/lib/dsh')) {
    throw new Error('停止的原容器无法证明实际镜像与旧 HOME 卷归属；停止迁移')
  }
  if (await adoptionVolumeExists(target, signal)) throw new Error('目标 HOME 卷已存在，未覆盖；请先核对迁移备份和卷内容')
  return image
}

async function adoptionVolumeExists(volume: string, signal: AbortSignal) {
  const output = await adoptionProbe(['volume', 'ls', '--filter', `name=${volume}`, '--format', '{{.Name}}'], signal)
  return output.split('\n').includes(volume)
}

async function ownsAdoptionVolume(volume: string, labels: Copy['labels'], signal: AbortSignal) {
  const output = await adoptionProbe(['volume', 'inspect', '--format', '{{json .}}', volume], signal)
  const record: unknown = JSON.parse(output)
  return adoptionObject(record) && record.Name === volume && record.Driver === 'local' && record.Scope === 'local'
    && (record.Options == null || adoptionObject(record.Options) && !Object.keys(record.Options).length)
    && Object.entries(labels).every(([key, value]) => adoptionObject(record.Labels) && record.Labels[key] === value)
}

export async function adoptionDockerAction(args: string[], signal: AbortSignal, message: string, environment?: NodeJS.ProcessEnv) {
  const result = await runCancellableProcess(['docker', ...args], { timeout: 300, signal, env: composeProcessEnvironment(environment) })
  if (result.returncode !== 0) throw new Error(message + '：' + redactInstanceText((result.stderr || result.stdout).trim()).slice(-400))
}

export async function copyAdoptionHome(copy: Copy, signal: AbortSignal) {
  const { source, target, image, labels } = copy
  const args = Object.entries(labels).flatMap(entry => ['--label', entry.join('=')])
  await adoptionDockerAction(['volume', 'create', ...args, target], signal, '创建接管 HOME 卷失败')
  if (!await ownsAdoptionVolume(target, labels, signal)) throw new Error('新 HOME 卷的本次迁移身份无法确认，拒绝写入')
  await adoptionDockerAction(['run', '--rm', '--network', 'none', '--pull', 'never', '--user', '0', '--entrypoint', '/bin/sh',
    '--mount', `type=volume,src=${source},dst=/from,readonly`, '--mount', `type=volume,src=${target},dst=/to`,
    image, '-c', 'cp -a /from/. /to/'], signal, '离线复制 HOME 失败')
}

export async function undoAdoptionCopy(copy: Copy) {
  const { target, labels } = copy
  const signal = AbortSignal.timeout(25_000)
  if (!await adoptionVolumeExists(target, signal)) return
  if (!await ownsAdoptionVolume(target, labels, signal)
    || await adoptionProbe(['ps', '-a', '--filter', `volume=${target}`, '--format', '{{.ID}}'], signal)
    || !await ownsAdoptionVolume(target, labels, signal)) throw new Error('目标 HOME 卷需要按本次备份人工核对')
  await adoptionDockerAction(['volume', 'rm', target], signal, '无法回收本次未发布的 HOME 卷')
}
