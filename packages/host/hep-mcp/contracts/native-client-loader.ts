import { existsSync } from 'node:fs'
import { runtimeModule, runtimePackageManifest } from '@harness-engineering-platform/hep-context/dsh-runtime'

const containerRuntime = '/opt/dsh/apps/cli/package.json'

export async function loadMcpClientRuntime() {
  const manifest = runtimePackageManifest('@deepseek-ai/dsh-mcp-client', existsSync(containerRuntime) ? containerRuntime : undefined)
  const { default: z } = await runtimeModule('@deepseek-ai/schemastery', manifest)
  const [{ createScope, scopeParentOf }, { createMcpToolDefinition }, { validateJsonSchemaValue }] = await Promise.all([
    runtimeModule('@deepseek-ai/dsh-scope', manifest),
    runtimeModule('@deepseek-ai/dsh-mcp-client', manifest),
    runtimeModule('@deepseek-ai/dsh-tools', manifest),
  ])
  return { z, createScope, scopeParentOf, createMcpToolDefinition, validateJsonSchemaValue }
}
