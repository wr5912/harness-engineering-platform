import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createResourceConnector, type ConnectorConfiguration } from '../../packages/host/hep-instances/contracts/resource-connector.ts'

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8')) as ConnectorConfiguration
  const connector = createResourceConnector(config)
  connector.server.listen(config.port ?? 0, config.host ?? '127.0.0.1', () => {
    process.stdout.write(JSON.stringify({ event: 'connector-ready', port: (connector.server.address() as { port: number }).port }) + '\n')
  })
}
