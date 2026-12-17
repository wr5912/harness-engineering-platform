export { backupWorkspaceDatabase } from './postgres-archive.mts'
export {
  corePostgresImage, corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres,
  startCorePostgres, stopCorePostgres, type CorePostgresPaths,
} from './postgres-core.mts'

export async function restoreAuthoritativePostgres(program: string, data: string, urlFile: string, archive: string, image?: string, replaceSchema = false) {
  const { loadPostgresProjections } = await import('./postgres-projection-entry.mts')
  const projections = await loadPostgresProjections(program)
  return projections.restoreAuthoritativePostgres(program, data, urlFile, archive, image, replaceSchema)
}
