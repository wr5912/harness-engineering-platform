import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { main } from '../dsh-eval.mts'
import { EvaluationError } from '../evaluation-execution-evidence.mts'
import { EvaluationRuntime } from '../evaluation-execution-runtime.mts'
import { instancesRoot } from '../evaluation-workspace.mts'
import { ProcessCleanupError } from '../scenario-analysis-process.mts'

const [repo, mode, runId] = process.argv.slice(2)
const originalChecked = EvaluationRuntime.prototype.checked
const originalRun = EvaluationRuntime.prototype.run
const imageId = 'sha256:' + 'b'.repeat(64)
const run = join(repo, 'evolution/runs', runId)
const marker = (name, text = 'ready') => writeFileSync(join(repo, name), text)
const selfCancel = async () => { process.kill(process.pid, 'SIGTERM'); await wait(40) }

EvaluationRuntime.prototype.run = async function (command, timeout, options) {
  const result = await originalRun.call(this, command, timeout, options)
  if (result.returncode) process.stderr.write(result.stderr)
  return result
}

EvaluationRuntime.prototype.checked = async function (command, label, timeout, options) {
  const result = await originalChecked.call(this, command, label, timeout, options)
  if (mode === 'handoff' && label === '创建 Run' || mode === 'record' && label === '记录 U-BASIC-001') await selfCancel()
  return result
}

EvaluationRuntime.prototype.startInstance = async function (_source, name) {
  if (mode.startsWith('starting-')) {
    if (mode === 'starting-registered') {
      const location = join(instancesRoot(repo), name)
      mkdirSync(location, { recursive: true })
      writeFileSync(join(location, 'evaluation-owner.json'), '{}')
    }
    return this.run([process.execPath, '-e', `
      require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)
    `, join(repo, 'startup.pid')], 10)
  }
  marker('started')
  const { runtime_image: image } = JSON.parse(readFileSync(join(run, 'inputs.lock.json'), 'utf8'))
  return { image_build_fingerprint: image.build_fingerprint, image_id: imageId, image_ref: imageId, image_tag: 'fixture',
    platform: 'linux/amd64', workspace_path: '/work/project' }
}

EvaluationRuntime.prototype.existingIdentity = async function () {
  return { instance_name: 'existing', instance_owned: false, asset_status: { current_digest: 'sha256:' + 'a'.repeat(64) },
    generation: { id: 'c'.repeat(64), started_at: '2026-01-01T00:00:00Z' }, business_control: { runtime_generation: 'fixture' },
    image_build_fingerprint: 'sha256:' + 'd'.repeat(64), image_id: imageId, image_ref: imageId, image_tag: 'fixture',
    platform: 'linux/amd64', workspace_path: '/work/project' }
}

EvaluationRuntime.prototype.authenticationUrl = async () => 'http://127.0.0.1:1/'

EvaluationRuntime.prototype.runDriver = async function (_executor, _url, cases, contract, evidence, _timeout, _image, persist) {
  if (contract.workspace_path !== '/work/project') throw new Error('test instance did not forward its actual work directory')
  if (mode === 'cleanup-failed') throw new ProcessCleanupError('driver-container-stop-unconfirmed')
  if (mode === 'post-cleanup') throw new EvaluationError('fixture-primary-failure')
  if (mode === 'record') {
    const [{ case_id }] = cases
    const location = join(evidence, case_id)
    mkdirSync(location, { recursive: true })
    writeFileSync(join(location, 'checks.json'), '{}\n')
    await persist(case_id, { case_id, execution_status: 'completed', verdict: 'passed', observation: 'fixture', evidence_ref: `evidence/${case_id}/checks.json` })
    return { rows: [] }
  }
  return this.run([process.execPath, '-e', `
    const { writeFileSync } = require('node:fs')
    const { spawn } = require('node:child_process')
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]))
    setInterval(() => {}, 1000)
  `, join(repo, 'driver-pids.json')], 10)
}

EvaluationRuntime.prototype.stopInstance = async function () {
  marker('stopping')
  await wait(200)
  marker('stopped')
  if (mode === 'post-cleanup') await selfCancel()
  return mode !== 'stop-failed'
}

process.exitCode = await main(['--repo', repo, '--source', 'business:cancel-fixture', '--run-id', runId, '--case', 'U-BASIC-001',
  '--review', 'none', ...(mode === 'existing' ? ['--instance-name', 'existing'] : [])])
