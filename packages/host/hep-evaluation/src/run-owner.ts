import { lstat, realpath, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hasCurrentProgramLayout, programPackageExports } from '@harness-engineering-platform/hep-context/program-io'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
export { assertFrozenSourceIdentity, frozenBusinessRunIdentity } from './run-identity.ts'

export type ArchivedEvaluationArtifacts = {
  paths: readonly string[]
  read(path: string, signal?: AbortSignal): Promise<Buffer | undefined>
}

type EvaluationRegistration = typeof import('@harness-engineering-platform/hep-persistence-postgres/evaluation-registration')
type EvaluationQueries = Pick<typeof import('@harness-engineering-platform/hep-persistence-postgres/evaluation-runs'),
  'evaluationInventory' | 'recentEvaluationRuns'>
export type EvaluationArtifactQueries = Pick<typeof import('@harness-engineering-platform/hep-persistence-postgres/evaluation-artifacts'),
  'evaluationRunArtifacts' | 'evaluationIndexArtifacts' | 'readEvaluationArtifact' | 'sampleEvaluationArtifact'>

const registrationEntry = './contracts/evaluation-registration.ts'
const runsEntry = './contracts/evaluation-runs.ts'
const artifactsEntry = './contracts/evaluation-artifacts.ts'
const persistencePackage = 'packages/host/hep-persistence-postgres'

async function entryPresent(file: string) {
  return lstat(file).then(() => true, error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  })
}

async function selectedFile(program: string, file: string) {
  const [root, target] = await Promise.all([realpath(program), realpath(file)])
  const name = relative(program, file)
  if (target !== join(root, name) || !(await stat(target)).isFile()) {
    throw new Error(`评测存储入口必须来自所选程序根：${name}`)
  }
  return target
}

async function declaredEvaluationEntries(program: string) {
  const packageRoot = join(program, persistencePackage)
  const exports = programPackageExports(program, persistencePackage, '评测存储')
  const currentLayout = hasCurrentProgramLayout(program)
  const registration = exports?.['./evaluation-registration'], runs = exports?.['./evaluation-runs']
  const artifacts = exports?.['./evaluation-artifacts']
  if (registration === undefined && runs === undefined && artifacts === undefined) {
    if (currentLayout || (await Promise.all([registrationEntry, runsEntry, artifactsEntry]
      .map(path => entryPresent(join(packageRoot, path))))).some(Boolean)) {
      throw new Error('当前安装的评测存储公开入口未声明：./evaluation-registration')
    }
    return
  }
  if (registration !== registrationEntry || runs !== runsEntry) {
    throw new Error('当前安装的评测存储公开入口声明不完整')
  }
  return { registration: join(packageRoot, registration), runs: join(packageRoot, runs), artifacts, currentLayout,
    artifactFile: join(packageRoot, artifactsEntry) }
}

export async function evaluationRunOwner() {
  const program = programRoot()
  const entries = await declaredEvaluationEntries(program)
  const registration = entries?.registration ?? join(program, 'packages/tooling/hep-deploy/platform-support/store/evaluation-registration.mts')
  if (!entries && !await entryPresent(registration)) return
  const selected: EvaluationRegistration = await import(pathToFileURL(await selectedFile(program, registration)).href)
  const database = selected.evaluationDatabase(program)
  if (database) {
    const legacy = join(program, 'packages/tooling/hep-deploy/platform-support/store/evaluation.mts')
    return { database, staging: selected.evaluationStaging, program,
      async loadRuns(): Promise<EvaluationQueries> {
        const file = await selectedFile(program, entries?.runs ?? legacy)
        return import(pathToFileURL(file).href)
      },
      async loadArtifacts(): Promise<EvaluationArtifactQueries> {
        if (!entries || (!entries.currentLayout && entries.artifacts === undefined && !await entryPresent(entries.artifactFile))) {
          return import(pathToFileURL(await selectedFile(program, legacy)).href)
        }
        if (entries.artifacts !== artifactsEntry) throw new Error('评测归档公开入口缺少有效声明：./evaluation-artifacts')
        return import(pathToFileURL(await selectedFile(program, entries.artifactFile)).href)
      },
    }
  }
}

export async function archivedEvaluationArtifacts(assetRoot: string, runId: string): Promise<ArchivedEvaluationArtifacts | undefined> {
  const owner = await evaluationRunOwner()
  if (!owner) throw new Error('评测 PostgreSQL 归档所有者不可用')
  const api = await owner.loadArtifacts()
  const rows = await api.evaluationRunArtifacts(assetRoot, owner.database, runId)
  if (!rows.length) return
  const files = new Map(rows.map(file => [file.path, file]))
  return { paths: [...files.keys()], read: async (path, signal) => {
    const row = files.get(path)
    return row ? api.readEvaluationArtifact(assetRoot, row, undefined, signal) : undefined
  } }
}
