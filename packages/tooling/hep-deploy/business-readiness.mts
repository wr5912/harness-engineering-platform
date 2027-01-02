import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gatewayHttpsStatus } from '../../host/hep-business-control/contracts/gateway-https-control.ts'
import type { BusinessEntryCheck } from '../../host/hep-gateway/contracts/entry.ts'
import { effectiveBusinessAccess } from '../../host/hep-instances/contracts/business-access.ts'
import { redactText } from '../../host/hep-context/contracts/redaction.ts'
import { listInstanceRegistrations } from '../../host/hep-persistence-postgres/contracts/instance-registration.ts'

const execute = promisify(execFile)

export async function readBusinessHttpsStatus(dataRoot: string) {
  try {
    const file = join(dataRoot, 'config/business-access.json')
    const gateway = JSON.parse(readFileSync(file, 'utf8')).gateway
    return await gatewayHttpsStatus(dataRoot, gateway?.https)
  } catch {
    return { state: 'unavailable' as const, error: '无法读取业务 HTTPS 配置，请核对 config/business-access.json' }
  }
}

export function businessHttpsSummary(result: Awaited<ReturnType<typeof readBusinessHttpsStatus>>) {
  if (result.state === 'unconfigured') return '业务 HTTPS：未配置'
  if (result.state === 'unavailable') return '业务 HTTPS：无法核验，' + result.error
  const labels = { 'awaiting-creation': '已配置，等待首次创建', issuing: '签发中', ready: '本机 TLS 已就绪', failed: '准备失败', degraded: '续期异常' }
  return [`业务 HTTPS：${labels[result.state]} ${result.origin}（${result.issuer}）`,
    result.expiresAt && '入口证书到期 ' + result.expiresAt, result.caExpiresAt && '根 CA 到期 ' + result.caExpiresAt,
    result.warning, result.error, result.retryAt && '下次重试 ' + result.retryAt].filter(Boolean).join('，')
}

/** 只读报告已有容器的镜像登记差异，不影响平台启动与容器自启动。 */
export async function reportBusinessRuntimeImages(programRoot: string, dataRoot: string): Promise<void> {
  try {
    const registrations = await listInstanceRegistrations(programRoot, dataRoot).catch(() => {
      throw new Error('无法读取当前工作区实例登记')
    })
    if (!registrations.length) return
    const { stdout } = await execute(process.env.HEP_NODE || process.env.HARNESS_NODE || process.execPath,
      [join(programRoot, 'packages/runtime/hep-business-runtime/adapter/managed-instance-runtime-image-audit.mts'), '--repo', dataRoot, 'runtime-image-audit'], {
      env: { ...process.env, HARNESS_ASSET_ROOT: dataRoot, HARNESS_PROGRAM_ROOT: programRoot }, timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    })
    const report = JSON.parse(stdout) as { instances: { name: string; status: string; warning?: string; error?: string }[] }
    for (const instance of report.instances.filter(item => item.status !== 'available')) {
      console.error(redactText(`提醒：实例 ${instance.name} Runtime：${instance.warning || instance.error || instance.status}`))
    }
  } catch (error) {
    console.error(redactText(`提醒：Runtime 镜像诊断未完成，平台继续启动：${error instanceof Error ? error.message : error}`))
  }
}

export async function checkRunningBusinessEntries(programRoot: string, dataRoot: string, signal?: AbortSignal): Promise<(BusinessEntryCheck & { name: string })[]> {
  signal?.throwIfAborted()
  const access = join(dataRoot, 'config/business-access.json')
  if (!existsSync(access) || !effectiveBusinessAccess(dataRoot, JSON.parse(readFileSync(access, 'utf8'))).gateway?.instances?.length) return []
  const { stdout } = await execute(process.env.HEP_NODE || process.env.HARNESS_NODE || process.execPath,
    [join(programRoot, 'packages/runtime/hep-business-runtime/adapter/managed-instance-ps.mts'), '--repo', dataRoot, 'ps', '--all'], {
    env: { ...process.env, HARNESS_ASSET_ROOT: dataRoot, HARNESS_PROGRAM_ROOT: programRoot }, signal, timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
  })
  const observed = JSON.parse(stdout) as { instances: { name: string; agent_id: string; state: string; business_gateway: boolean }[] }
  return Promise.all(observed.instances.filter(instance => instance.state === 'unknown' || instance.business_gateway && instance.state === 'running').map(async instance => {
    if (instance.state === 'unknown') return { name: instance.name, url: '', ready: false, detail: '容器状态读取失败，无法确认业务入口' }
    try {
      const { checkBusinessGatewayEntry } = await import('../../host/hep-gateway/contracts/entry.ts')
      return { name: instance.name, ...await checkBusinessGatewayEntry(dataRoot, instance.agent_id, instance.name, signal) }
    }
    catch (error) { return { name: instance.name, url: '', ready: false, detail: error instanceof Error ? error.message : '业务入口配置或实例登记无效，请核对当前工作区' } }
  }))
}

export async function reportBusinessReadiness(programRoot: string, dataRoot: string, signal?: AbortSignal): Promise<void> {
  try {
    const entries = await checkRunningBusinessEntries(programRoot, dataRoot, signal)
    if (signal?.aborted) return
    const failed = entries.filter(entry => !entry.ready)
    if (failed.length) console.error(`平台已启动，以下业务实例入口仍不可用：\n${failed.map(entry => `${entry.name}：${entry.detail}`).join('\n')}`)
    else if (entries.length) console.log(`已核对 ${entries.length} 个运行中业务实例的网页入口与接入版本`)
  } catch {
    if (!signal?.aborted) console.error('平台已启动，但业务实例入口检查未完成；请执行部署在线核验并检查 Docker 状态')
  }
}
