const nativePythonQuery = `import importlib, importlib.metadata as metadata, json, sys
from contextlib import redirect_stdout
from packaging.requirements import Requirement

def observe(line):
    requirement = Requirement(line.split(' --hash=')[0])
    applies = requirement.marker is None or requirement.marker.evaluate()
    fact = dict(requirement=line, applies=applies, name=requirement.name, specifier=str(requirement.specifier))
    if not applies:
        return fact
    try:
        distribution = metadata.distribution(requirement.name)
    except metadata.PackageNotFoundError:
        return dict(fact, version=None)
    fact.update(version=distribution.version, matches=distribution.version in requirement.specifier)
    if fact['matches']:
        for name in (distribution.read_text('top_level.txt') or '').splitlines():
            if not name.strip():
                continue
            try:
                importlib.import_module(name.strip())
            except Exception as error:
                return dict(fact, importError=f'{name.strip()}: {error}')
    return fact

facts = []
with redirect_stdout(sys.stderr):
    for line in json.loads(sys.argv[1]):
        fact = observe(line)
        facts.append(fact)
        if fact['applies'] and (not fact.get('matches') or 'importError' in fact):
            break
print(json.dumps(facts))
`

export const runtimeProbeCommand = `import { spawnSync } from 'node:child_process';
const check = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(command + ': ' + (result.error?.message || result.stderr || result.stdout || '进程未成功完成'));
  return result.stdout;
};`

export function pythonDependencyQuery(requirements: readonly string[]) {
  const query = requirements.length ? `check('python3', ['-c', ${JSON.stringify(nativePythonQuery)}, JSON.stringify(pythonRequirements)])` : 'null'
  return `const pythonRequirements = ${JSON.stringify(requirements)};\nconst pythonObservations = ${query};`
}

export function readRuntimeDependencyProbeReceipt(output: string) {
  const receipt = JSON.parse(output.trim().split('\n').at(-1) || '{}')
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('容器未返回有效的 Runtime 依赖探针回执')
  return receipt
}

function parseObservations(raw: unknown): unknown[] {
  let parsed: unknown
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw) } catch { parsed = undefined }
  }
  if (!Array.isArray(parsed)) throw new Error('容器未返回有效的 Python 依赖观测')
  return parsed
}

function checkObservation(requirement: string, value: unknown): boolean {
  const observation = value as { requirement?: unknown; applies?: unknown; name?: unknown; version?: unknown;
    specifier?: unknown; matches?: unknown; importError?: unknown } | undefined
  if (observation?.requirement !== requirement || typeof observation.applies !== 'boolean'
    || typeof observation.name !== 'string' || typeof observation.specifier !== 'string') {
    throw new Error(`容器的 Python 依赖观测与声明不一致：${requirement}`)
  }
  if (!observation.applies) return false
  if (typeof observation.version !== 'string' || observation.matches !== true) {
    throw new Error(`${observation.name}: expected ${observation.specifier || 'installed'}, got ${observation.version ?? 'missing'}`)
  }
  if (observation.importError !== undefined) {
    throw new Error(`Python 依赖 ${observation.name} 无法导入：${String(observation.importError)}`)
  }
  return true
}

export function verifyPythonDependencyObservations(requirements: readonly string[], raw: unknown) {
  if (!requirements.length) return { status: 'not-required' as const, checked: 0, skipped: 0 }
  const observations = parseObservations(raw)
  const checked = requirements.filter((requirement, index) => checkObservation(requirement, observations[index])).length
  if (observations.length !== requirements.length) throw new Error('容器的 Python 依赖观测数量与声明不一致')
  return { status: 'passed' as const, checked, skipped: requirements.length - checked }
}
