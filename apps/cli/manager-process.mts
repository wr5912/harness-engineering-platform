import { launchManager } from '../../packages/tooling/hep-deploy/manager-workspace-mount.mts'

export { launchManager }

if (import.meta.main) {
  launchManager(process.argv.slice(2))
}
