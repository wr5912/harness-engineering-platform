const stateWords = 624
const wordMask = 0xffff_ffffn
const mix = (word: number, factor: number) => Math.imul(word ^ (word >>> 30), factor)

function seedWords(seed: bigint) {
  let remaining = seed < 0n ? -seed : seed
  const words: number[] = []
  do {
    words.push(Number(remaining & wordMask))
    remaining >>= 32n
  } while (remaining)
  return words
}

function initialize(seed: bigint) {
  const key = seedWords(seed), state = new Uint32Array(stateWords)
  state[0] = 19650218
  for (let i = 1; i < stateWords; i++) state[i] = mix(state[i - 1], 1812433253) + i
  let i = 1, j = 0
  function advance() {
    if (++i !== stateWords) return
    state[0] = state[stateWords - 1]
    i = 1
  }
  for (let count = Math.max(stateWords, key.length); count > 0; count--) {
    state[i] = (state[i] ^ mix(state[i - 1], 1664525)) + key[j] + j
    advance()
    j = (j + 1) % key.length
  }
  for (let count = stateWords - 1; count > 0; count--) {
    state[i] = (state[i] ^ mix(state[i - 1], 1566083941)) - i
    advance()
  }
  state[0] = 0x8000_0000
  return state
}

function twist(state: Uint32Array) {
  for (let i = 0; i < stateWords; i++) {
    const bits = (state[i] & 0x8000_0000) | (state[(i + 1) % stateWords] & 0x7fff_ffff)
    state[i] = state[(i + 397) % stateWords] ^ (bits >>> 1) ^ (bits & 1 ? 0x9908_b0df : 0)
  }
}

// 保留已登记的 CPython Random 整数 seed、getrandbits 与 shuffle 重放结果。
export function seededShuffle(seed: bigint) {
  const state = initialize(seed)
  let index = stateWords
  function bits(count: number) {
    if (index === stateWords) { twist(state); index = 0 }
    let value = state[index++]
    value ^= value >>> 11
    value ^= (value << 7) & 0x9d2c_5680
    value ^= (value << 15) & 0xefc6_0000
    value ^= value >>> 18
    return value >>> (32 - count)
  }
  function below(upper: number) {
    const count = 32 - Math.clz32(upper)
    let value = bits(count)
    while (value >= upper) value = bits(count)
    return value
  }
  return function shuffle<T>(values: T[]) {
    for (let i = values.length - 1; i > 0; i--) {
      const j = below(i + 1)
      const picked = values[j]
      values[j] = values[i]
      values[i] = picked
    }
  }
}
