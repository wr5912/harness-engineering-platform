import { rmSync } from 'node:fs'
import { loadEnvironment } from '../env/config.mts'
import { invalidateBusinessAuthorityProjection } from '../plugin/src/business-control/authority.ts'
import { mcpRuntimeCatalogPath } from '../plugin/src/mcp/store.ts'
import { restoreDatabase } from './backup.mts'
import { refreshBusinessProjection } from './business-control.mts'
import { invalidateGatewayProjection } from './gateway-projection.mts'
import { refreshInstanceGatewayProjection } from './instances.mts'
import { mcpAuthorityProjectionPath } from './mcp-credentials-projection.mts'
import { refreshMcpRegistry } from './mcp-credentials.mts'

/** 恢复后的状态可能早于本地投影。校验包通过后才使投影失效，按恢复结果重建。 */
export async function restoreAuthoritativePostgres(program: string, data: string, urlFile: string, archive: string, image?: string) {
  const environment = loadEnvironment({ root: program })
  const instances = environment.HEP_INSTANCE_PG_ENABLED.value === true
  const business = environment.HEP_BUSINESS_CONTROL_PG_ENABLED.value === true
  const mcp = environment.HEP_MCP_PG_ENABLED.value === true
  const result = restoreDatabase(urlFile, archive, image, () => {
    if (instances) invalidateGatewayProjection(data)
    if (business) invalidateBusinessAuthorityProjection(data)
    if (mcp) {
      rmSync(mcpAuthorityProjectionPath(data), { force: true })
      rmSync(mcpRuntimeCatalogPath(data), { force: true })
    }
  })
  try {
    if (instances) await refreshInstanceGatewayProjection(data, urlFile)
    if (business) await refreshBusinessProjection(data, urlFile)
    if (mcp) await refreshMcpRegistry(data, urlFile)
  } catch (error) {
    throw new Error('数据库已恢复，工作区运行投影重建失败。请核对已启用的数据域与恢复后的工作区归属', { cause: error })
  }
  return result
}
