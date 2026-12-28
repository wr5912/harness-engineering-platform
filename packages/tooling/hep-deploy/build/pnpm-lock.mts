import { isDeepStrictEqual } from 'node:util'

export function pnpmInstalledLockMatches(wanted: string, installed: string, parse: (source: string) => any): boolean {
  if (wanted === installed) return true
  const expected = parse(wanted)
  const actual = parse(installed)
  // pnpm 的虚拟存储用补丁哈希代替仓库锁中带相对路径的记录。
  for (const [name, patch] of Object.entries<{ hash?: string; path?: string } | string>(expected.patchedDependencies ?? {})) {
    if (typeof patch === 'object' && typeof patch?.hash === 'string' && typeof patch.path === 'string'
      && typeof actual.patchedDependencies?.[name] === 'string') expected.patchedDependencies[name] = patch.hash
  }
  return isDeepStrictEqual(expected, actual)
}
