import { constants } from 'node:fs'
import { copyFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { evaluationIndexFiles, listedEvaluationArtifacts as listedArtifacts,
  verifiedEvaluationArtifact as verifiedArtifact } from './evaluation-artifacts.ts'
import { decisionRow, selectedDecisions, type EvaluationDecisionPayload } from './evaluation-decisions.ts'
import { evaluationPath, regularDigest, runIdPattern } from './evaluation-format.ts'
import { assertEvaluationActive as assertActive, assertEvaluationOwner as assertOwner,
  evaluationImportReceipt as receipt, selectedEvaluationRuns as selectedRuns,
  type EvaluationImportReceipt as ImportReceipt } from './evaluation-runs.ts'
import { reconcileEvaluationRun as reconcileRun, sameEvaluationValue as equivalent,
  type EvaluationRun, type RunArtifact } from './evaluation-sealing.ts'
import { withReadStore as withStore, type createStore } from './postgres-store.ts'

type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
type EvaluationReaders = {
  readEvaluationRunFiles(files: RunArtifact[], id: string): EvaluationRun
  parseEvaluationDecision(value: unknown, id?: string): EvaluationDecisionPayload
}

export async function reconcileEvaluation(readers: EvaluationReaders, dataRoot: string, file: string) {
  const workspace = workspaceIdentity(dataRoot)
  return withStore(file, db => db.transaction().setAccessMode('read only').setIsolationLevel('repeatable read').execute(async transaction => {
    const registered = await receipt(transaction, workspace)
    if (!registered?.activated_at) return { workspace_id: workspace.id, active: false, runs: 0, decisions: 0, artifacts: 0,
      issues: [{ path: 'hep.domain_imports', reason: '评测域 PostgreSQL 权威尚未启用' }] }
    await assertOwner(transaction, workspace)
    return reconcileSealedEvaluation(readers, transaction, workspace, registered)
  }))
}

async function reconcileSealedEvaluation(readers: EvaluationReaders, db: Store, workspace: Workspace, imported: ImportReceipt) {
  const runs = await selectedRuns(db, workspace)
  const decisions = await selectedDecisions(db, workspace)
  const issues: { path: string; reason: string }[] = []
  if (runs.length + decisions.length < imported.row_count) {
    issues.push({ path: 'hep.domain_imports', reason: '当前评测登记数量少于启用回执' })
  }
  const verifiedRuns = new Set<string>()
  let artifacts = 0
  for (const row of runs) {
    const indexed = await listedArtifacts(db, workspace, row.run_key)
    artifacts += indexed.length
    let run: EvaluationRun
    try {
      const files: RunArtifact[] = []
      for (const item of indexed) {
        const path = evaluationPath(item.path)
        files.push({ path, absolute: await verifiedArtifact(workspace, item), sha256: item.sha256, bytes: Number(item.bytes), mode: item.mode })
      }
      run = readers.readEvaluationRunFiles(files, row.run_key)
    } catch (error) {
      issues.push({ path: 'evolution/runs/' + row.run_key, reason: (error as Error).message })
      continue
    }
    const differences = await reconcileRun(db, workspace, run, row, indexed)
    if (differences.length) issues.push(...differences)
    else verifiedRuns.add(run.id)
  }
  for (const row of decisions) {
    try {
      const decision = readers.parseEvaluationDecision(row.conclusion, row.decision_key)
      if (equivalent(decisionRow(decision), row) && decision.runs.every(run => verifiedRuns.has(run))) continue
    } catch { }
    issues.push({ path: 'evolution/decisions/' + row.decision_key, reason: 'Decision 结论、导出提交或 Run 关联不符' })
  }
  return { workspace_id: workspace.id, source_digest: imported.source_digest, runs: runs.length, decisions: decisions.length,
    artifacts, active: true, issues }
}

export async function assertEvaluationDatabase(dataRoot: string, file: string) {
  const workspace = workspaceIdentity(dataRoot)
  return withStore(file, db => assertActive(db, workspace))
}

export async function materializeEvaluation(dataRoot: string, file: string, target: string, selected: string[], listing = false) {
  const workspace = workspaceIdentity(dataRoot)
  const metadata = new Set(evaluationIndexFiles)
  return withStore(file, async db => {
    await assertActive(db, workspace)
    const available = (await selectedRuns(db, workspace)).map(row => row.run_key)
    const missing = []
    for (const run of selected.length ? selected : available) {
      if (!runIdPattern.test(run)) throw new Error('Run ID 无效')
      if (!available.includes(run)) { missing.push(run); continue }
      for (const row of await listedArtifacts(db, workspace, run)) {
        if (listing && !metadata.has(row.path)) continue
        const destination = join(target, 'evolution', 'runs', run, evaluationPath(row.path))
        const source = await verifiedArtifact(workspace, row)
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
        await copyFile(source, destination, constants.COPYFILE_EXCL)
        if (regularDigest(destination).sha256 !== row.sha256) throw new Error('证据读取时发生变化')
      }
    }
    return { missing, available }
  })
}
