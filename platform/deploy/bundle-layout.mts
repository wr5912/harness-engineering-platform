/** 平台 ZIP 根与五仓工作区使用同一相对布局；安装材料独立存放。 */
export const bundlePaths = {
  program: 'harness-engineering-platform',
  data: 'manager-workspace/harness-engineering-platform-data',
  managerHome: 'platform-manager-dsh-home',
  business: 'manager-workspace/business-agents',
  install: 'install',
  manifest: 'install/manifest.json',
  offline: 'install/offline',
  images: 'install/images',
  hostResources: 'install/host-resources',
  repositories: 'install/repositories',
} as const
