import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import type { Context } from './types.mts'

const program = fileURLToPath(new URL('../../', import.meta.url))
const managedTypeScript = /^(agents\/[a-z0-9-]+(?:\/variants\/VAR-[a-zA-Z0-9-]+)?)\/dsh-home\/profiles\/[^/]+\/harness-bundle\/plugins\//u
const sha256 = (value: Buffer | Uint8Array) => createHash('sha256').update(value).digest('hex')

type BuildReceipt = {
  schema_version: number; source_inputs_version: number; source_sha256: string; build_digest: string
  entry_path: string; output_path: string; esm_sha256: string
}

function managedBuildReceipt(context: Pick<Context, 'read'>, candidate: string, entry: string, output: string, bytes: Buffer): BuildReceipt | undefined {
  const path = join(candidate, 'harness.yaml')
  const manifest = context.read(path)
  if (!manifest) return
  const harness = parse(manifest.toString('utf8')) as { asset_builds?: Record<string, BuildReceipt> } | undefined
  const receipt = harness?.asset_builds?.[entry]
  if (receipt?.schema_version === 1 && receipt.source_inputs_version === 1 && receipt.entry_path === entry
    && receipt.output_path === output && receipt.esm_sha256 === sha256(bytes)
    && /^[a-f0-9]{64}$/u.test(receipt.build_digest) && /^[a-f0-9]{64}$/u.test(receipt.source_sha256)) return receipt
}

/** 只有相同检查快照的源码能重新生成完全相同的制品时，才只度量来源。 */
export async function verifiedManagedBuildArtifact(context: Pick<Context, 'root' | 'read'>, output: string, source: string, bytes?: Buffer) {
  const root = managedTypeScript.exec(source)?.[1]
  if (!root || !bytes) return false
  const candidate = join(context.root, root)
  const entryPath = relative(root, source), outputPath = relative(root, output)
  try {
    const receipt = managedBuildReceipt(context, root, entryPath, outputPath, bytes)
    if (!receipt) return false
    const { compileManagedAsset } = await import('@harness-engineering-platform/hep-engineering/asset-compiler')
    const built = await compileManagedAsset({
      program, candidate, entry: join(candidate, entryPath), output: join(candidate, outputPath),
      standardDependencyIssues: (_manifest, name) => [name],
      beforeBundle(sources) {
        for (const { path, sha256: digest } of sources) {
          const input = context.read(join(root, path))
          if (!input || sha256(input) !== digest) throw new Error('Managed 构建输入与当前检查快照不一致')
        }
        return { __WORKFLOW_BUILD_DIGEST__: JSON.stringify(receipt.build_digest),
          __WORKFLOW_SOURCE_DIGEST__: JSON.stringify(receipt.source_sha256) }
      },
    })
    return bytes.equals(built.artifact)
  } catch {
    return false
  }
}
