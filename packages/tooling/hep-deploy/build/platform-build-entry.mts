import { lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { programPackageExports } from '../../../host/hep-context/contracts/program-io.ts'

const owner = 'packages/tooling/hep-deploy'
const specifier = './platform-bundles'
const current = './build/platform-bundles.mts'
const buildDirectory = 'packages/tooling/hep-deploy/platform-support/plugin'
const historical = `${buildDirectory}/build.mjs`

export function platformBuildEntry(programRoot: string) {
  const root = resolve(programRoot)
  const declaration = programPackageExports(root, owner, '平台构建')?.[specifier]
  const declared = declaration !== undefined
  if (declared && declaration !== current) throw new Error(`平台构建公开入口声明无效：${specifier}`)
  const relative = declared ? join(owner, current) : historical
  const file = join(root, relative)
  const entry = lstatSync(file, { throwIfNoEntry: false })
  if (!entry) throw new Error(`${declared ? '平台构建公开' : '历史平台构建'}入口缺失：${relative}`)
  const selected = realpathSync(root)
  if (!entry.isFile() || realpathSync(file) !== join(selected, relative)) {
    throw new Error(`平台构建入口必须是所选程序根内的实体文件：${file}`)
  }
  const cwd = join(root, buildDirectory)
  if (!lstatSync(cwd, { throwIfNoEntry: false })?.isDirectory() || realpathSync(cwd) !== join(selected, buildDirectory)) {
    throw new Error(`平台构建工作目录必须位于所选程序根：${cwd}`)
  }
  return { file, cwd, declared }
}
