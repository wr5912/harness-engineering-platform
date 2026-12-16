import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const program = new URL('../../', import.meta.url)

export function installPackageContracts(root, name, contracts, snapshotLog) {
  const source = new URL(`packages/host/${name}/`, program)
  const directory = join(root, 'packages', 'host', name)
  const manifest = JSON.parse(readFileSync(new URL('package.json', source), 'utf8'))
  const exports = {}
  for (const contract of contracts) {
    const target = manifest.exports[contract]
    const path = join(directory, target)
    const selected = JSON.stringify(new URL(target, source).href)
    const replacement = snapshotLog && contract === './business-authority-store' ? `
        import { writeFileSync } from 'node:fs'
        import { withBusinessAuthoritySnapshot as withSnapshot } from ${selected}
        export function withBusinessAuthoritySnapshot(data, file, read) {
          return withSnapshot(data, file, (snapshot, db, workspace) => {
            writeFileSync(${JSON.stringify(snapshotLog)}, JSON.stringify([data, file, workspace.id]))
            return read(snapshot, db, workspace)
          })
        }
      ` : ''
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `export * from ${selected}\n${replacement}`)
    exports[contract] = target
  }
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ type: 'module', exports }))
}

export function installPostgresContracts(root, contracts) {
  installPackageContracts(root, 'hep-persistence-postgres', contracts)
}

export function installRegistryPackages(root, snapshotLog) {
  installPackageContracts(root, 'hep-instances', ['./postgres-registry'])
  installPackageContracts(root, 'hep-persistence-postgres', ['./instance-database', './business-authority-store', './business-permission-audit'], snapshotLog)
}
