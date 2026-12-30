import { rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadEnvironment } from '@harness-engineering-platform/hep-context/environment'
import { invalidateBusinessAuthorityProjection } from '@harness-engineering-platform/hep-business-control/authority-projection'
import { loadBusinessAuthorityStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import { invalidateGatewayProjection } from '@harness-engineering-platform/hep-instances/route-projection-write'
import { createPostgresRegistry } from '@harness-engineering-platform/hep-instances/postgres-registry'
import { mcpRuntimeCatalogPath } from '@harness-engineering-platform/hep-mcp/runtime-catalog'
import { mcpAuthorityProjectionPath } from '@harness-engineering-platform/hep-mcp/credential-projection'
import { restoreDatabase } from './postgres-archive.mts'
import { refreshMcpProjections } from './mcp-registry-maintenance.mts'

// 命令可以单独指定环境配置根，业务权威实现随当前装载的程序版本提供。
const installedProgram = fileURLToPath(new URL('../../..', import.meta.url))
const { refreshInstanceGatewayProjection } = createPostgresRegistry(installedProgram)

async function projectionDomains(program: string) {
  const environment = loadEnvironment({ root: program })
  const business = environment.HEP_BUSINESS_CONTROL_PG_ENABLED.value === true
    ? await loadBusinessAuthorityStore(installedProgram) : undefined
  return { instances: environment.HEP_INSTANCE_PG_ENABLED.value === true, business, mcp: environment.HEP_MCP_PG_ENABLED.value === true }
}

async function rebuildProjections(program: string, { instances, business, mcp }: Awaited<ReturnType<typeof projectionDomains>>, data: string, urlFile: string) {
  if (instances) await refreshInstanceGatewayProjection(data, urlFile)
  if (business) await business.refreshBusinessProjection(data, urlFile)
  if (mcp) await refreshMcpProjections(data, urlFile, program)
}

export async function refreshPostgresProjections(program: string, data: string, urlFile: string) {
  return rebuildProjections(program, await projectionDomains(program), data, urlFile)
}

/** 恢复后的状态可能早于本地投影。校验包通过后才使投影失效，按恢复结果重建。 */
export async function restoreAuthoritativePostgres(program: string, data: string, urlFile: string, archive: string, image?: string,
  replaceSchema = false, approvedDigest?: string) {
  const domains = await projectionDomains(program)
  let invalidated = false
  let result
  try {
    result = restoreDatabase(urlFile, archive, image, () => {
      invalidated = true
      if (domains.instances) invalidateGatewayProjection(data)
      if (domains.business) invalidateBusinessAuthorityProjection(data)
      if (domains.mcp) {
        rmSync(mcpAuthorityProjectionPath(data), { force: true })
        rmSync(mcpRuntimeCatalogPath(data), { force: true })
      }
    }, replaceSchema, data, approvedDigest)
  } catch (restoreError) {
    if (invalidated && approvedDigest !== undefined) {
      try { await rebuildProjections(program, domains, data, urlFile) }
      catch (projectionError) {
        throw new AggregateError([restoreError, projectionError], '数据库恢复失败，保留的数据库运行投影无法重建')
      }
    }
    throw restoreError
  }
  try {
    await rebuildProjections(program, domains, data, urlFile)
  } catch (error) {
    throw new Error('数据库已恢复，工作区运行投影重建失败。请核对已启用的数据域与恢复后的工作区归属', { cause: error })
  }
  return result
}
