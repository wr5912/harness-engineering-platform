import { createRequire } from 'node:module'
import { runtimeRequire } from '../../../host/hep-context/contracts/dsh-runtime.ts'

interface ProfileNativeLibrary {
  func<T>(declaration: string): T
}

interface ProfileNativeBinding {
  load(name: null): ProfileNativeLibrary
  errno(): number
}

export function nativeProfileExchange(runtime: string) {
  const failure = '当前系统没有目录原子交换能力；平台 Profile 未更新。'
  if (process.platform !== 'linux') throw new Error(failure)
  let errno: () => number
  let setpgid: (pid: number, group: number) => number
  let getpgrp: () => number
  let strerror: (code: number) => string
  let renameat2: (oldDir: number, oldPath: string, newDir: number, newPath: string, flags: number) => number
  try {
    const owner = '@deepseek-ai/dsh-subprocess-local'
    const require = createRequire(runtimeRequire(owner, runtime).resolve(owner))
    const binding: ProfileNativeBinding = require('koffi')
    errno = () => binding.errno()
    const libc = binding.load(null)
    getpgrp = libc.func('int getpgrp()')
    setpgid = libc.func('int setpgid(int, int)')
    strerror = libc.func('str strerror(int)')
    renameat2 = libc.func('int renameat2(int, const char*, int, const char*, unsigned int)')
  } catch (cause) { throw new Error(failure, { cause }) }

  if (getpgrp() !== process.pid && setpgid(0, 0) !== 0) {
    throw new Error(`无法建立 Profile 迁移进程组：${strerror(errno())}；平台 Profile 未更新。`)
  }
  return (active: string, staging: string) => {
    const atCurrentDirectory = -100
    const exchange = 2
    if (renameat2(atCurrentDirectory, active, atCurrentDirectory, staging, exchange) !== 0) {
      throw new Error(`管理助手 Profile 目录原子交换失败：${strerror(errno())}；平台 Profile 未更新。`)
    }
  }
}
