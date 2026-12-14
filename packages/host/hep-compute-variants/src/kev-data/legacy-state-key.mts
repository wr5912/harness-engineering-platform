import { nativeJson, sha } from './native-input.mts'

// CPython 3.10 的 Unicode 13 casefold 用于已签名的来源分组，冻结与 Node Unicode 17 的差异。
const identityRanges = [
  [0x131, 0x131], [0x13a0, 0x13f5], [0x1c89, 0x1c89], [0x2c2f, 0x2c2f], [0xa7c0, 0xa7c0], [0xa7cb, 0xa7cc],
  [0xa7ce, 0xa7ce], [0xa7d0, 0xa7d0], [0xa7d2, 0xa7d2], [0xa7d4, 0xa7d4], [0xa7d6, 0xa7d6], [0xa7d8, 0xa7d8],
  [0xa7da, 0xa7da], [0xa7dc, 0xa7dc], [0x10570, 0x1057a], [0x1057c, 0x1058a], [0x1058c, 0x10592], [0x10594, 0x10595],
  [0x10d50, 0x10d65], [0x16ea0, 0x16eb8],
]
const whitespace = /[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/gu

function fold(point: string) {
  const code = point.codePointAt(0)!
  if (code >= 0x13f8 && code <= 0x13fd) return String.fromCodePoint(code - 8)
  if (code >= 0xab70 && code <= 0xabbf) return String.fromCodePoint(code - 0x97d0)
  if (code === 0x1e9e) return 'ss'
  if (identityRanges.some(([start, end]) => code >= start && code <= end)) return point
  return point.toUpperCase().toLowerCase()
}

export function legacyStateKey(state: unknown, owner?: object) {
  const source = typeof state === 'string' ? state : nativeJson(state, true, owner, 'state')
    .replace(/"(?:[^"\\]|\\.)*"|[,:]/gs, token => token.startsWith('"') ? token : token + ' ')
  return sha(Array.from(source, fold).join('').split(whitespace).filter(Boolean).join(' '))
}
