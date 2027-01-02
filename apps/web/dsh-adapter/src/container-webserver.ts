import { sitePath } from './sites.ts'
import { createMountedWebServer, legacyLanConfig } from './index.ts'
import { runtimeModule } from '../../../../packages/host/hep-context/contracts/dsh-runtime.ts'
import { managedWebBasePathEnv } from '../../../../packages/host/hep-context/contracts/paths.ts'

const { default: WebServer } = await runtimeModule('@deepseek-ai/dsh-host-webserver', '/opt/dsh/packages/host/webserver/package.json')
const { default: z } = await runtimeModule('@deepseek-ai/schemastery', '/opt/dsh/packages/host/webserver/package.json')
export default createMountedWebServer(WebServer, sitePath('assistant', process.env[managedWebBasePathEnv] || undefined),
  undefined, legacyLanConfig(WebServer, z))
