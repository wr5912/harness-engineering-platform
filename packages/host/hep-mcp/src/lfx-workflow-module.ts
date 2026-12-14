import type { CompositionWorkflow, LfxBundle, Soc } from '../contracts/composition-runtime.ts'

export async function typedWorkflow(bundle: LfxBundle, invoke: Soc): Promise<CompositionWorkflow | undefined> {
  if (!bundle.typescript) return undefined
  const module = await import('data:text/javascript;base64,' + Buffer.from(bundle.typescript).toString('base64'))
  return module.create(invoke)
}
