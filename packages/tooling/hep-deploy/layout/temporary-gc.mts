// 保留部署命令和已有适配器的公开入口，目录租约统一由 hep-context 实现。
export { allocateCommandScratch, allocateCommandTemporaryDirectory, allocateTaskTemporaryDirectory, autoClean,
  cleanTmp, inspectTemporaryRegistration, platformPackageDirectory, platformPackageScratchReference, releaseCommandScratchReference,
  trackGcDirectory } from '../../../host/hep-context/contracts/temporary-gc.ts'
