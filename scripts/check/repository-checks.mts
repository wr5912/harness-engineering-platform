import { basename } from 'node:path'
import type { Check, Point } from './types.mts'

const common = ['C-AGENTS-01', 'C-DATA-01', 'C-SSOT-06', 'C-COMMIT-01', 'C-SEC-01', 'C-PORT-01',
  'C-DOC-02', 'C-TEST-01', 'C-TEST-02', 'C-REV-01', 'C-CFG-01', 'C-CFG-05']
const sources = ['C-SSOT-01', 'C-TS-01']

export const requiredChecks = {
  control: [...common, ...sources],
  platform: [...common, ...sources, 'C-DATA-03', 'C-SSOT-02', 'C-SSOT-05', 'C-ISO-01', 'C-ISO-02',
    'C-DOC-01', 'C-DOC-03', 'C-DOC-04', 'C-EXT-01', 'C-EXT-02', 'C-EXT-03', 'C-CON-01', 'C-CON-02',
    'C-CON-03', 'C-CON-04', 'C-CON-06', 'C-CON-07', 'C-DEP-01', 'C-DEP-03', 'C-DEP-04', 'C-DEP-06',
    'C-DEP-07', 'C-CFG-02', 'C-CFG-03', 'C-CFG-04'],
  data: [...common, ...sources, 'C-LFX-01', 'C-DEP-07'],
  manager: [...common, 'C-TS-01'],
  business: [...common, 'C-CON-05', 'C-EXT-01'],
  platformPlugins: [...common, ...sources, 'C-EXT-01'],
  businessPlugins: [...common, ...sources, 'C-EXT-01'],
}

export type CheckRole = keyof typeof requiredChecks
const roots: Record<string, CheckRole> = {
  'hep-lab': 'control', 'harness-engineering-platform': 'platform', 'harness-engineering-platform-data': 'data',
  'business-agents': 'business', 'platform-manager-dsh-home': 'manager',
  'dsh-platform-plugins': 'platformPlugins', 'dsh-business-plugins': 'businessPlugins',
}

export function checkRole(root: string) {
  const name = basename(root)
  return Object.hasOwn(roots, name) ? roots[name] : undefined
}

export function verifyRegistry(role: CheckRole, ids: string[]) {
  const required = requiredChecks[role]
  const missing = required.filter(id => !ids.includes(id))
  const extra = ids.filter(id => !required.includes(id))
  if (missing.length || extra.length || new Set(ids).size !== ids.length) {
    throw Error(`${role} 检查登记不符，缺少 ${missing.join('、') || '无'}，多余或重复 ${extra.join('、') || ids.filter((v,i) => ids.indexOf(v) !== i).join('、') || '无'}`)
  }
}

export function requiredAt(role: CheckRole, rules: readonly Check[], point: Point, id?: string, commit = false) {
  return requiredChecks[role].filter(key => !id || key === id).filter(key => {
    const rule = rules.find(item => item.id === key)
    if (!rule) throw Error(`缺少必检项实现 ${key}`)
    return rule.points.includes(point) && rule.scope === (commit ? 'commit' : 'files')
  })
}

export function verifyResults(report: any, point: Point, required: string[]) {
  if (report?.point !== point || !Array.isArray(report.checks) || report.skipped?.length || report.deferred?.length) {
    throw Error('仓库检查缺少本阶段执行原件 ' + required.join('、'))
  }
  for (const id of required) {
    const matches = report.checks.filter((item: any) => item?.id === id)
    if (matches.length !== 1 || !['pass', 'warn', 'fail', 'error'].includes(matches[0]?.status)
      || matches[0].skipped || matches[0].deferred || report.ok && ['fail', 'error'].includes(matches[0].status)) {
      throw Error(`${point} 点必检项 ${id} 缺少有效执行结果`)
    }
  }
  if (report.checks.some((item: any) => !required.includes(item?.id))) throw Error('仓库检查回执范围与所选阶段不符')
}
