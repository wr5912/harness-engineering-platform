import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { readStrictJson } from './strict-json.ts'

const descriptorName = 'apps/cli/package.json'
const contractName = 'packages/host/hep-context/contracts/program-io.ts'
type IoCommand = 'instance-io' | 'evaluation-io'
const labels = { 'instance-io': '实例登记', 'evaluation-io': '评测存储' } as const

export function programIoLayout(command: IoCommand, exportMap: Record<string, unknown> | undefined, present: (name: string) => boolean) {
  const target = exportMap?.['./' + command]
  const modern = 'apps/cli/' + command + '.mts'
  const historical = 'packages/tooling/hep-deploy/platform-support/store/' + command + '-cli.mts'
  const label = labels[command]
  if (target === undefined) {
    if (present(modern) || present(contractName)) throw new Error(label + ' CLI 入口未声明')
    return present(historical) ? { name: historical, declared: false } : undefined
  }
  if (target !== './' + command + '.mts') throw new Error(label + ' CLI 入口声明无效')
  if (!present(modern)) throw new Error(label + ' CLI 入口缺失：' + modern)
  return { name: modern, declared: true }
}

export function programFile(root: string, name: string, subject: string) {
  const file = join(root, name)
  if (isAbsolute(name) || name.split(sep).includes('..')) throw new Error(subject + '越界：' + file)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || realpathSync(file) !== join(realpathSync(root), name)) {
    throw new Error(subject + '越界：' + file)
  }
  return file
}

export function programIoEntry(root: string, command: IoCommand) {
  const subject = labels[command] + ' CLI 入口'
  const descriptor = programFile(root, descriptorName, subject)
  const exportMap = descriptor === undefined ? undefined : readStrictJson(descriptor).exports
  const entry = programIoLayout(command, exportMap, name => Boolean(lstatSync(join(root, name), { throwIfNoEntry: false })))
  if (!entry) return undefined
  const file = programFile(root, entry.name, subject)
  if (!file && entry.declared) throw new Error(labels[command] + ' CLI 入口缺失：' + join(root, entry.name))
  return file ? { name: entry.name, file, descriptor: entry.declared ? descriptor : undefined } : undefined
}

type ProgramPackageExport = { owner: string; specifier: string; target: string; historical: string; label: string }

export function hasCurrentProgramLayout(root: string) {
  return lstatSync(join(root, contractName), { throwIfNoEntry: false }) !== undefined
}

export function programPackageExports(root: string, owner: string, label: string): Record<string, unknown> | undefined {
  const manifest = programFile(root, join(owner, 'package.json'), label + '入口')
  if (!manifest) return
  try {
    const { exports } = readStrictJson(manifest)
    if (exports !== undefined && (!exports || typeof exports !== 'object' || Array.isArray(exports))) {
      throw new Error('exports 必须为对象')
    }
    return exports
  } catch (cause) {
    throw new Error(`${label}包清单无效：${manifest}`, { cause })
  }
}

export function programPackageEntry(root: string, { owner, specifier, target, historical, label }: ProgramPackageExport, requireDeclared = false) {
  const source = join(owner, target)
  const subject = label + '入口'
  const declaration = programPackageExports(root, owner, label)?.[specifier]
  if (declaration === undefined) {
    if (requireDeclared || lstatSync(join(root, source), { throwIfNoEntry: false })
      || hasCurrentProgramLayout(root)) {
      throw new Error(`${label}公开入口未声明：${specifier}`)
    }
    const file = programFile(root, historical, subject)
    if (!file) throw new Error(`历史${label}入口缺失：${historical}`)
    return { file, declared: false }
  }
  if (declaration !== target) throw new Error(`${label}公开入口声明无效：${specifier}`)
  const file = programFile(root, source, subject)
  if (!file) throw new Error(`${label}公开入口缺失：${source}`)
  return { file, declared: true }
}
