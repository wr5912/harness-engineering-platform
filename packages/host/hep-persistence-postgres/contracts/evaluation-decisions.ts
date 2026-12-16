import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { assertEvaluationActive as assertActive, evaluationKey as key } from './evaluation-runs.ts'
import { sameEvaluationValue as equivalent, type EvaluationJson } from './evaluation-sealing.ts'
import { sql, withReadStore as withStore, type createStore } from './postgres-store.ts'

type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
type DecisionRow = { decision_key: string; conclusion: EvaluationJson; exported_commit: string | null; runs: (string | null)[] }

export type EvaluationDecisionPayload = { id: string; value: EvaluationJson; runs: string[]; exported: string | null }

export async function storeDecision(db: Store, workspace: Workspace, decision: EvaluationDecisionPayload) {
  const id = key(workspace, decision.id)
  await sql`insert into hep.decisions (id, workspace_id, decision_key, conclusion, exported_commit)
    values (${id}, ${workspace.id}, ${decision.id}, ${JSON.stringify(decision.value)}::jsonb, ${decision.exported})`.execute(db)
  for (const run of decision.runs) await sql`insert into hep.decision_runs (decision_id, run_id) values (${id}, ${key(workspace, run)})`.execute(db)
}

export function decisionRow(decision: EvaluationDecisionPayload): DecisionRow {
  return { decision_key: decision.id, conclusion: decision.value, exported_commit: decision.exported, runs: [...decision.runs].sort() }
}

export async function selectedDecisions(db: Store, workspace: Workspace, ids?: string[]) {
  const scope = ids ? sql`and decision.decision_key = any(${ids}::text[])` : sql``
  return (await sql<DecisionRow>`select decision.decision_key, decision.conclusion, decision.exported_commit,
      array(select case when runs.workspace_id = decision.workspace_id then runs.run_key end
        from hep.decision_runs linked join hep.runs runs on runs.id = linked.run_id
        where linked.decision_id = decision.id order by runs.run_key) as runs
    from hep.decisions decision where decision.workspace_id = ${workspace.id} ${scope} order by decision.decision_key`.execute(db)).rows
}

export async function recordEvaluationDecision(dataRoot: string, file: string, decision: EvaluationDecisionPayload) {
  const workspace = workspaceIdentity(dataRoot)
  return withStore(file, db => db.transaction().execute(async transaction => {
    await assertActive(transaction, workspace)
    await sql`select pg_advisory_xact_lock(hashtextextended(${key(workspace, 'decision:' + decision.id)},0))`.execute(transaction)
    const [existing] = await selectedDecisions(transaction, workspace, [decision.id])
    if (existing) {
      if (!equivalent(decisionRow(decision), existing)) throw new Error('该 Decision 已登记且内容不同')
    } else {
      const { rows } = await sql`select run_key from hep.runs where workspace_id = ${workspace.id}
        and run_key = any(${decision.runs}::text[]) and status in ('completed', 'failed', 'cancelled')`.execute(transaction)
      if (rows.length !== decision.runs.length) throw new Error('Decision 引用的 Run 未封存或不属于当前工作区')
      await storeDecision(transaction, workspace, decision)
    }
    return { status: existing ? 'unchanged' : 'recorded', decision_id: decision.id, run_ids: decision.runs }
  }))
}

export async function readEvaluationDecision(dataRoot: string, file: string, id: string) {
  const workspace = workspaceIdentity(dataRoot)
  return withStore(file, async db => {
    await assertActive(db, workspace)
    const decision = (await sql<{ conclusion: EvaluationJson }>`select conclusion from hep.decisions
      where workspace_id = ${workspace.id} and decision_key = ${id}`.execute(db)).rows[0]
    if (!decision) throw new Error('未在 PostgreSQL 中找到 Decision')
    return decision.conclusion
  })
}
