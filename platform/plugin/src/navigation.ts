import type { PageId, PlatformNavigation } from './protocol.ts'
import { businessIdentity } from './business-identity.ts'

const pages: PageId[] = ['home', 'conversations', 'agents', 'evaluation', 'instances', 'gateway', 'mcp', 'modules', 'database']
const fields = ['agent_id', 'experiment_id', 'run_id', 'case_id', 'feedback_id', 'job_id', 'instance_name', 'source_id', 'server_id', 'group_id', 'composition_id', 'version_id', 'tab'] as const
const runTabs = ['report', 'results', 'trace', 'files', 'datasets'] as const
const assetPath = (value: string | null | undefined): value is string => Boolean(value && value.length <= 2048 && !/[\\\0\r\n]/.test(value) && value.split('/').every(part => part !== '' && part !== '.' && part !== '..'))
function taggedBusinessSource(value: string) {
  if (!value.startsWith('business:') || !value.includes('@')) return false
  try {
    const { tag } = businessIdentity(value)
    return Boolean(tag && !/[\u0000-\u0020\u007f\\]/.test(tag))
  } catch { return false }
}

export function readNavigation(hash: string): PlatformNavigation {
  const [path, query] = hash.replace(/^#\/?/, '').split('?')
  const page = pages.includes(path as PageId) ? path as PageId : 'home'
  const result: PlatformNavigation = { page }
  if (page === 'database') return result
  const params = new URLSearchParams(query)
  for (const field of fields) {
    const value = params.get(field)
    if (value && value.length <= 200 && (/^[A-Za-z0-9_.:-]+$/.test(value) ||
      (field === 'source_id' || field === 'experiment_id') && taggedBusinessSource(value))) result[field] = value
  }
  if (page === 'evaluation' && result.run_id) { delete result.job_id; if (result.tab === 'jobs') result.tab = 'runs' }
  const asset = params.get('asset_path')
  if (page === 'agents' && result.tab === 'assets' && assetPath(asset)) result.asset_path = asset
  const runTab = params.get('run_tab')
  if (page === 'evaluation' && result.tab === 'runs' && result.run_id && !result.case_id && runTabs.includes(runTab as typeof runTabs[number])) result.run_tab = runTab === 'trace' ? 'files' : runTab as typeof runTabs[number]
  const listView = params.get('list_view')
  if (listView === 'agents' || listView === 'variants') result.list_view = listView
  const version = params.get('version')
  if (version === 'draft' || version === 'published') result.version = version
  if (params.get('intent') === 'start_eval') result.intent = 'start_eval'
  return result
}

export function navigationHash(target: PlatformNavigation) {
  if (target.page === 'database') return '#/database'
  const params = new URLSearchParams()
  for (const field of fields) if (field !== 'job_id' && target[field]) params.set(field, field === 'tab' && target.page === 'evaluation' && target.tab === 'jobs' ? 'runs' : target[field])
  if (target.page === 'agents' && target.tab === 'assets' && assetPath(target.asset_path)) params.set('asset_path', target.asset_path)
  if (target.page === 'evaluation' && target.tab === 'runs' && target.run_id && !target.case_id && target.run_tab && target.run_tab !== 'report' && runTabs.includes(target.run_tab)) params.set('run_tab', target.run_tab === 'trace' ? 'files' : target.run_tab)
  if (target.list_view === 'agents' || target.list_view === 'variants') params.set('list_view', target.list_view)
  if (target.version === 'draft' || target.version === 'published') params.set('version', target.version)
  if (target.intent === 'start_eval') params.set('intent', target.intent)
  return `#/${target.page}${params.size ? `?${params}` : ''}`
}
