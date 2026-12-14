export { createInstancesHandler, parseJsonObjects } from '@harness-engineering-platform/hep-instances/management'

export function loadInstancesPlugin() {
  return import('@harness-engineering-platform/hep-instances')
}
