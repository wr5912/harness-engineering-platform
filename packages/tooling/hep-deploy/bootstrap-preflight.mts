import { defaultListenIPv4 } from '../../host/hep-context/contracts/listen-address.ts'
import type { Check } from './bootstrap/workspace.ts'

export function requireBootstrapNode() {
  const [major, minor, patch] = process.versions.node.split('.').map(Number)
  const supported = major === 24 && (minor > 22 || minor === 22 && patch >= 3)
    || major === 26 && (minor > 13 || minor === 13 && patch >= 1) || major > 26
  if (!supported) throw new Error('初始化服务需要 Node.js ^24.22.3 || >=26.13.1')
}

function initializationPreview(root: string, host: string, port: number, publicUrl: string | null, checks: Check[]) {
  return { mode: 'initialization', asset_root: root,
    base_url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/hep/`, public_url: publicUrl, host, port, checks }
}

export async function bootstrapPreflight(root: string, host: string, port: number, publicUrl: string | null = null) {
  let state: Awaited<ReturnType<typeof import('./bootstrap/workspace.ts').inspectWorkspace>>
  try {
    requireBootstrapNode()
    const { inspectWorkspace } = await import('./bootstrap/workspace.ts')
    state = await inspectWorkspace(root)
  } catch {
    throw new Error('无法检查数据工作区；请核对 Node.js ^24.22.3 || >=26.13.1、Git 与数据目录读取权限。')
  }
  const missingDependencies = state.checks
    .filter(check => ['dsh', 'pnpm', 'git'].includes(check.id) && check.status !== 'ok')
    .map(check => check.id)
  if (missingDependencies.length) {
    throw new Error(`启动依赖不可用：${missingDependencies.join(', ')}；请恢复命令后重试。`)
  }
  if (state.ready) return { ready: true }
  return { ready: false, preview: initializationPreview(state.root, host || defaultListenIPv4(), port, publicUrl, state.checks) }
}
