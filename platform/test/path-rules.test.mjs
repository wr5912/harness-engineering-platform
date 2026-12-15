import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { pathsCheck } from '../check/path-rules.mts'

test('按源码结构统计重复路径，并保留制品的相对合同字面量', () => {
  const files = new Map([
    ['platform/deploy/probe.mts', "const directory = join(assetRoot, '.local/artifacts')\nconst member = '.hep/state/bundle-member'\nconst home = homedir()\nconst legacy = /^\\.local\\/business-sources\\//\nconst cache = join(assetRoot, '.hep/state/cache')"],
    ['platform/paths.mts', "return join(root, '.local')"],
    ['runtime/adapters/example.py', 'cache = root / ".local/cache"\nhome = Path.home()'],
    ['platform/tool-wrapper.sh', 'cache="$root/.local/cache"\n# "$root/.local/comment"'],
    ['mcp/shared/report/verify.mjs', "const scratch = join(root, '.local')\nconst other = join(root, 'mcp/.local')\nconst viaUrl = new URL('../../../.local', import.meta.url)\nconst work = new URL('../../../.tmp/work', import.meta.url)"],
  ])
  const found = pathsCheck.run({ files: [...files.keys()], read: path => Buffer.from(files.get(path)) })
  assert.deepEqual(found.map(({ path, line, metric }) => [path, line, metric]), [
    ['platform/deploy/probe.mts', 1, 'local-path'],
    ['platform/deploy/probe.mts', 3, 'home-root'],
    ['platform/deploy/probe.mts', 4, 'local-path'],
    ['runtime/adapters/example.py', 1, 'local-path'],
    ['runtime/adapters/example.py', 2, 'home-root'],
    ['platform/tool-wrapper.sh', 1, 'local-path'],
    ['mcp/shared/report/verify.mjs', 1, 'local-path'],
    ['mcp/shared/report/verify.mjs', 2, 'local-path'],
    ['mcp/shared/report/verify.mjs', 3, 'local-path'],
  ])
})

test('提交检查只核对暂存基线，本地检查才回写下降的计数', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-path-hook-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' })
  git('init', '--quiet')
  const write = (path, text) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const staged = '{"C-SSOT-02":{"local-path":2,"home-root":0}}\n'
  const worktree = '{"C-SSOT-02":{"local-path":1,"home-root":0}}\n'
  write('.hep/checks.json', '{"checks":["C-SSOT-02"]}\n')
  write('.hep/check-exemptions.yaml', '[]\n')
  write('.hep/ratchet.json', staged)
  write('platform/consumer.mts', 'const legacy = /^\\.local\\/business-sources\\//\n')
  git('add', '.')
  write('.hep/ratchet.json', worktree)
  const runner = fileURLToPath(new URL('../check/runner.mts', import.meta.url))
  const ran = spawnSync(process.execPath, [runner, '--root', root, '--id', 'C-SSOT-02', '--point', 'H', '--strict', '--json'], { encoding: 'utf8' })
  assert.equal(ran.status, 0, ran.stderr || ran.stdout)
  const [report] = JSON.parse(ran.stdout).repositories
  assert.deepEqual(report.checks[0].counts, { 'local-path': 1, 'home-root': 0 })
  assert.equal(report.changedBaseline, false)
  assert.equal(readFileSync(join(root, '.hep/ratchet.json'), 'utf8'), worktree)
  assert.equal(git('show', ':.hep/ratchet.json').toString(), staged)

  write('mcp/shared/report/verify.mjs', "new URL('../../../.local', import.meta.url)\n")
  git('add', '.hep/ratchet.json', 'mcp/shared/report/verify.mjs')
  const forbidden = spawnSync(process.execPath, [runner, '--root', root, '--id', 'C-SSOT-02', '--point', 'H', '--strict', '--json'], { encoding: 'utf8' })
  const [forbiddenReport] = JSON.parse(forbidden.stdout).repositories
  assert.equal(forbidden.status, 1, forbidden.stderr || forbidden.stdout)
  assert.ok(forbiddenReport.checks[0].findings.some(finding => finding.path === 'mcp/shared/report/verify.mjs'))
})
