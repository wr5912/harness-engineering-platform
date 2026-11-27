import { rmSync } from 'node:fs'
import { loadEnvironment } from '../env/config.mts'
import { invalidateBusinessAuthorityProjection } from '../plugin/src/business-control/authority.ts'
import { mcpRuntimeCatalogPath } from '../plugin/src/mcp/store.ts'
import { restoreDatabase } from './backup.mts'
import { refreshBusinessProjection } from './business-control.mts'
import { invalidateGatewayProjection } from './gateway-projection.mts'
import { refreshInstanceGatewayProjection } from './instances.mts'
import { mcpAuthorityProjectionPath } from './mcp-credentials-projection.mts'
import { refreshMcpProjections } from './mcp-credentials.mts'

function projectionDomains(program: string) {
  const environment = loadEnvironment({ root: program })
  return { instances: environment.HEP_INSTANCE_PG_ENABLED.value === true,
    business: environment.HEP_BUSINESS_CONTROL_PG_ENABLED.value === true,
    mcp: environment.HEP_MCP_PG_ENABLED.value === true }
}

async function rebuildProjections(program: string, { instances, business, mcp }: ReturnType<typeof projectionDomains>, data: string, urlFile: string) {
  if (instances) await refreshInstanceGatewayProjection(data, urlFile)
  if (business) await refreshBusinessProjection(data, urlFile)
  if (mcp) await refreshMcpProjections(data, urlFile, program)
}

export function refreshPostgresProjections(program: string, data: string, urlFile: string) {
  return rebuildProjections(program, projectionDomains(program), data, urlFile)
}

/** 恢复后的状态可能早于本地投影。校验包通过后才使投影失效，按恢复结果重建。 */
export async function restoreAuthoritativePostgres(program: string, data: string, urlFile: string, archive: string, image?: string, replaceSchema = false) {
  const domains = projectionDomains(program)
  const result = restoreDatabase(urlFile, archive, image, () => {
    if (domains.instances) invalidateGatewayProjection(data)
    if (domains.business) invalidateBusinessAuthorityProjection(data)
    if (domains.mcp) {
      rmSync(mcpAuthorityProjectionPath(data), { force: true })
      rmSync(mcpRuntimeCatalogPath(data), { force: true })
    }
  }, replaceSchema)
  try {
    await rebuildProjections(program, domains, data, urlFile)
  } catch (error) {
    throw new Error('数据库已恢复，工作区运行投影重建失败。请核对已启用的数据域与恢复后的工作区归属', { cause: error })
  }
  return result
}
