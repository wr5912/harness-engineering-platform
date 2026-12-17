export const isolatedPtcFrameLimit = 1024 * 1024
export const isolatedPtcOutputLimit = 32 * 1024
export const isolatedPtcTemporaryRoot = '/.tmp'
export const isolatedPtcWorkerCwd = isolatedPtcTemporaryRoot + '/ptc-work'
export const isolatedPtcWorkerDeadlineMs = 120_000

export const isolatedPtcWorkerBootstrap = String.raw`
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Transform } from 'node:stream'

const root = '/opt/dsh/packages/ptc-runtime/ptc-runtime-node'
const cwd = ${JSON.stringify(isolatedPtcWorkerCwd)}
const maxFrameBytes = ${isolatedPtcFrameLimit}
const maxOutputBytes = ${isolatedPtcOutputLimit}
const [expectedVersion, programDigest] = process.argv.slice(1)
const controlFd = 7

function workerEntry() {
  const path = root + '/package.json'
  const pkg = JSON.parse(readFileSync(path, 'utf8'))
  const name = '@deepseek-ai/dsh-ptc-runtime-node'
  const entry = createRequire(path).resolve(name + '/process')
  if (pkg.name !== name || pkg.version !== expectedVersion || entry !== root + '/lib/process.js'
    || realpathSync(entry) !== entry || !lstatSync(entry).isFile()) {
    throw new Error('locked PTC worker unavailable')
  }
  return entry
}

function boundedFrames(validate) {
  let frameBytes = 0
  let parts = []
  return new Transform({
    transform(chunk, _encoding, callback) {
      try {
        let offset = 0
        while (offset < chunk.length) {
          const newline = chunk.indexOf(10, offset)
          const part = chunk.subarray(offset, newline < 0 ? chunk.length : newline)
          frameBytes += part.length
          if (frameBytes > maxFrameBytes) throw new Error('control frame too large')
          parts.push(part)
          if (newline < 0) break
          const frame = Buffer.concat(parts, frameBytes)
          validate?.(frame)
          this.push(Buffer.concat([frame, Buffer.from([10])]))
          parts = []
          frameBytes = 0
          offset = newline + 1
        }
        callback()
      } catch (error) {
        callback(error)
      }
    },
    flush(callback) {
      if (frameBytes) return callback(new Error('incomplete control frame'))
      callback()
    },
  })
}

function approvedProgram(programDigest) {
  if (!/^sha256:[a-f0-9]{64}$/.test(programDigest)) throw new Error('approved PTC program unavailable')
  let dispatched = false
  return frame => {
    const message = JSON.parse(frame.toString('utf8'))
    if (dispatched && (message?.t === 's' || message?.t === 'q' && message.m === 'revoke'
      && Array.isArray(message.a) && message.a.length === 0)) return
    if (dispatched || message?.t !== 'q' || message.m !== 'run' || typeof message.i !== 'string' || !message.i
      || !Array.isArray(message.a) || message.a.length !== 2 || message.a[0] !== cwd) throw new Error('invalid PTC program request')
    const data = message.a[1]
    if (typeof data?.code !== 'string' || !data.code.isWellFormed() || data.programFormat !== 'function-body' || data.retainsState !== false
      || !Number.isSafeInteger(data.maxOutputBytes) || data.maxOutputBytes < 4 || data.maxOutputBytes > maxOutputBytes) {
      throw new Error('invalid PTC execution parameters')
    }
    if ('sha256:' + createHash('sha256').update(data.code).digest('hex') !== programDigest) throw new Error('PTC program digest mismatch')
    dispatched = true
  }
}

function startWorker() {
  const validate = approvedProgram(programDigest)
  const entry = workerEntry()
  mkdirSync(cwd, { mode: 0o700 })
  const child = spawn(process.execPath, [
    '--permission',
    '--allow-fs-read=/opt/dsh',
    '--allow-fs-read=' + cwd,
    '--max-old-space-size=128',
    '--experimental-vm-modules',
    entry,
    String(maxFrameBytes),
  ], {
    cwd,
    env: { DSH_SUBPROCESS_CONTROL: 'pipe' },
    stdio: [...Array(controlFd).fill('ignore'), 'pipe'],
  })
  const control = child.stdio[controlFd]
  if (!control) {
    child.once('error', () => {})
    child.kill('SIGTERM')
    throw new Error('PTC worker control channel unavailable')
  }
  const toWorker = boundedFrames(validate)
  const fromWorker = boundedFrames()
  let failure
  let eofTimer
  let killTimer

  const stop = code => {
    if (failure !== undefined) return
    failure = code
    process.stdin.unpipe(toWorker)
    process.stdin.destroy()
    toWorker.destroy()
    fromWorker.destroy()
    control.destroy()
    child.kill('SIGTERM')
    killTimer = setTimeout(() => child.kill('SIGKILL'), 1500).unref()
  }
  const loseIo = () => stop(1)
  const interrupt = () => stop(130)
  const terminate = () => stop(143)
  const eof = () => { eofTimer = setTimeout(() => stop(124), 1500).unref() }
  const deadline = setTimeout(() => stop(124), ${isolatedPtcWorkerDeadlineMs}).unref()
  process.stdin.once('end', eof)
  process.stdin.on('error', loseIo)
  process.stdout.on('error', loseIo)
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', terminate)
  for (const stream of [control, toWorker, fromWorker]) stream.on('error', loseIo)
  child.once('error', loseIo)
  child.once('close', (code, signal) => {
    clearTimeout(eofTimer)
    clearTimeout(killTimer)
    clearTimeout(deadline)
    process.stdin.unpipe(toWorker)
    process.stdin.destroy()
    process.stdin.off('end', eof)
    process.stdin.off('error', loseIo)
    process.removeListener('SIGINT', interrupt)
    process.removeListener('SIGTERM', terminate)
    process.exitCode = failure ?? code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)
  })
  process.stdin.pipe(toWorker).pipe(control)
  control.pipe(fromWorker).pipe(process.stdout, { end: false })
}

try {
  startWorker()
} catch {
  process.stderr.write('Cannot start the isolated PTC worker.\n')
  process.exitCode = 1
}
`
