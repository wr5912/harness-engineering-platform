export const nativeMcpArtifactDirectory = 'lib/native-mcp'
export const nativeMcpArtifactFiles = ['index.mjs', 'client.js', 'package.json'] as const
export const nativeMcpHostSource = 'packages/host/hep-mcp/src/native-gateway-entry.ts'
export const nativeMcpClientSource = 'packages/host/hep-mcp/src/manager-ui/native-client.tsx'
export const nativeMcpManifestSource = 'packages/host/hep-mcp/resources/native-manager/manifest.json'
export const businessMcpManagerArtifact = 'business/mcp-manager.js'

export function businessMcpManagerModule(staged = false) {
  const target = staged ? '../mcp-manager.js' : '../lib/mcp-manager.js'
  return `export * from ${JSON.stringify(target)};\n`
}
