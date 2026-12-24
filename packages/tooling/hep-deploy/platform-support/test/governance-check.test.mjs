import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { gitleaksCommand } from '../../../../../scripts/check/rules.mts'
import { temporaryDirectory } from '../../../../../tests/support/testkit.mts'
import { businessQuality } from '../../../../host/hep-assets/src/business-quality.ts'

const project = fileURLToPath(new URL('../../../../../', import.meta.url))
const runner = join(project, 'scripts/check/runner.mts')

function fixture(t) {
  const root = temporaryDirectory(t, 'hep-check-test-')
  const env = { ...process.env, HEP_CHECK_PROGRAM_ROOT: project, HEP_NODE: process.execPath }
  const run = (command, args) => spawnSync(command, args, { cwd: root, env, encoding: 'utf8' })
  const git = (...args) => {
    const result = run('git', args)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const write = (path, value) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), value)
  }
  git('init', '-q')
  git('config', 'user.name', 'fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  const { test_suites } = JSON.parse(readFileSync(join(project, '.hep/checks.json'), 'utf8'))
  write('.hep/checks.json', JSON.stringify({ test_suites, checks: ['C-DATA-01', 'C-SSOT-01', 'C-SSOT-06', 'C-COMMIT-01', 'C-SEC-01',
    'C-PORT-01', 'C-DOC-01', 'C-DOC-02', 'C-TEST-01', 'C-TEST-02', 'C-REV-01', 'C-TS-01'] }))
  write('.hep/check-exemptions.yaml', '[]\n')
  write('.hep/ratchet.json', '{}\n')
  write('README.md', '# 建立测试仓\n')
  git('add', '.')
  git('commit', '-qm', '建立检查测试仓', '-m', '初始化基线配置和示例文档。')
  const check = (id, ...options) => {
    const result = run(process.execPath, [runner, '--json', '--strict', '--id', id, ...options])
    assert.ok(result.stdout, result.stderr)
    const report = JSON.parse(result.stdout).repositories[0]
    assert.ok(report.checks, report.error)
    assert.equal(report.checks.length, 1)
    return { status: result.status, rule: report.checks[0], raw: result.stdout, report }
  }
  return { root, write, run, git, check }
}

test('C-DATA-01 从暂存区读取大文件，即使工作树已变小', t => {
  const { write, git, check } = fixture(t)
  write('bulk.txt', Buffer.alloc(1_000_001))
  git('add', 'bulk.txt')
  write('bulk.txt', '已缩小')
  const result = check('C-DATA-01', '--point', 'H')
  assert.equal(result.status, 1)
  assert.equal(result.rule.findings[0].path, 'bulk.txt')
})

test('C-SSOT-06 拒绝生成目录中的改动，并检查暂存忽略规则', t => {
  const { write, git, check } = fixture(t)
  write('dist/result.txt', '生成内容')
  write('.gitignore', 'dist/\n')
  git('add', '.gitignore')
  git('add', '-f', 'dist/result.txt')
  const result = check('C-SSOT-06', '--point', 'H')
  assert.equal(result.status, 1)
  assert.ok(result.rule.findings.some(item => item.path === 'dist/result.txt'))
  assert.ok(result.rule.findings.some(item => item.path === '.gitignore'))
})

test('C-SSOT-06 只允许控制仓跟踪工作区标记，拒绝强制暂存助手文件', t => {
  const { write, git, check } = fixture(t)
  write('.hep/sources.json', '{}')
  write('manager-workspace/.manager-workspace', '管理工作区')
  write('manager-workspace/.hep/state/tasks/sample/out/report.md', '临时交付')
  write('manager-workspace/handoff/report.md', '根层交接稿')
  write('tests/fixtures/input.pdf', '固定输入')
  git('add', '-f', '.hep/sources.json', 'manager-workspace', 'tests/fixtures/input.pdf')
  const result = check('C-SSOT-06', '--point', 'H')
  assert.equal(result.status, 1)
  assert.deepEqual(result.rule.findings.map(item => item.path).sort(), [
    'manager-workspace/.hep/state/tasks/sample/out/report.md',
    'manager-workspace/handoff/report.md',
  ])
})

test('C-SSOT-01 只允许在工作区锁维护当前提交，保留 Run 事件的提交来源', t => {
  const { write, check } = fixture(t)
  const commit = 'a'.repeat(40)
  for (const path of ['config/repositories.json', '.hep/sources.json', '.hep/workspace.lock.yaml']) {
    write(path, JSON.stringify({ repositories: { business: { commit } } }))
  }
  write('locks/repositories.yaml', 'repositories: {}\n')
  write('evolution/runs/run-fixture.json', JSON.stringify({ commit }))
  const result = check('C-SSOT-01')
  assert.equal(result.status, 1)
  assert.deepEqual(result.rule.findings.map(({ path }) => path).sort(),
    ['.hep/sources.json', 'config/repositories.json', 'locks/repositories.yaml'])
})

test('真实 Git 提交经过 pre-commit 和 commit-msg，可用完整说明提交修复', t => {
  const { root, write, run, git } = fixture(t)
  cpSync(join(project, '.hep/hooks'), join(root, '.hep/hooks'), { recursive: true, verbatimSymlinks: true })
  git('config', 'core.hooksPath', '.hep/hooks')
  write('platform/new-code.py', 'print("fixture")\n')
  git('add', 'platform/new-code.py')
  const invalidCode = run('git', ['commit', '-qm', '添加示例源码', '-m', '用于测试提交入口。'])
  assert.equal(invalidCode.status, 1)
  assert.match(invalidCode.stderr, /C-TS-01\s+FAIL/)
  git('rm', '--cached', 'platform/new-code.py')
  write('README.md', '# 生成良好的提交说明\n')
  git('add', 'README.md')
  const invalidMessage = run('git', ['commit', '-qm', '修复问题', '-m', '有正文但标题泛化。'])
  assert.equal(invalidMessage.status, 1)
  assert.match(invalidMessage.stderr, /C-COMMIT-01\s+FAIL/)
  git('commit', '-qm', '补充检查入口说明', '-m', '说明提交检查验证了暂存文件与提交消息。')
})

test('C-SEC-01 用 gitleaks 检测暂存日志中的合成凭据并只输出位置', t => {
  const { write, git, check } = fixture(t)
  const binary = spawnSync(gitleaksCommand(), ['version'], { encoding: 'utf8' })
  assert.equal(binary.status, 0, '请先运行 scripts/check/bootstrap-gitleaks.sh')
  const fake = 'ghp_' + 'ABCDEFGHIJKLMNOP0123456789abcdefghij'
  write('logs/test.log', `token=${fake}\n`)
  git('add', 'logs/test.log')
  write('logs/test.log', '已脱敏\n')
  const result = check('C-SEC-01', '--point', 'H')
  assert.equal(result.status, 1)
  assert.equal(result.rule.findings[0].path, 'logs/test.log')
  assert.ok(!result.raw.includes(fake))
})

test('C-PORT-01 拦截普通源码中的已登记端口，允许 env schema', t => {
  const { write, check } = fixture(t)
  write('packages/host/hep-context/contracts/environment-schema.ts', 'export const port = 18120\n')
  write('platform/service.mts', 'export const port = 18120\n')
  const result = check('C-PORT-01')
  assert.equal(result.status, 1)
  assert.deepEqual(result.rule.findings.map(({ path }) => path), ['platform/service.mts'])
})

test('C-TEST-02 拒绝增加源码文本断言，保留行为结果断言', t => {
  const { write, check } = fixture(t)
  write('.hep/ratchet.json', '{"C-TEST-02":{"source-text-assertions":0}}\n')
  write('sample.test.mjs', `const source = readFileSync('service.ts', 'utf8')\nassert.match(source, /sample/)\nassert.equal(runService().status, 200)\n`)
  write('test_sample.py', `source = Path('service.py').read_text()\nassert 'sample' in source\nassert serve().status == 200\n`)
  const result = check('C-TEST-02')
  assert.equal(result.status, 1)
  assert.deepEqual(result.rule.findings.filter(item => item.path !== '.hep/ratchet.json').map(item => [item.path, item.line]),
    [['sample.test.mjs', 2], ['test_sample.py', 2]])
})

test('C-DOC-01 检查过程目录的清单及审计快照，保留明确在途的计划', t => {
  const { check, write } = fixture(t)
  const plan = '.hep/plans/fixture/PLAN.md', rows = '.hep/plans/fixture/checks.jsonl'
  write(rows, '{}\n')
  assert.equal(check('C-DOC-01').rule.findings[0]?.path, plan)
  write(plan, '---\nstatus: active\npurpose: 追踪当前安装合同\n---\n# 计划\n')
  assert.equal(check('C-DOC-01').status, 0)
  write('.hep/test-audit.json', '{"lifecycle":{"purpose":"历史盘点","status":"done","completedAt":"2000-01-01"}}')
  assert.ok(check('C-DOC-01').rule.findings.some(item => item.path === '.hep/test-audit.json'))
})

test('C-DOC-02 从固定 Git 对象读取历史路径，拒绝标签和改写后的路径', t => {
  const { check, write, git } = fixture(t)
  const sha = git('rev-parse', 'HEAD').trim()
  write('.hep/history.md', `原件 \`git show ${sha}:README.md\`\n`)
  assert.equal(check('C-DOC-02').status, 0)
  write('.hep/history.md', `原件 \`git show ${sha}:docs/README.md\`\n失效标签 \`git show old:README.md\`\n`)
  const result = check('C-DOC-02')
  assert.equal(result.status, 1)
  assert.deepEqual(result.rule.findings.map(item => item.line), [1, 2])
})

test('C-DOC-02 校验缺失文件和同文件链接锚点', t => {
  const { write, check } = fixture(t)
  write('README.md', '# 初始说明\n\n[链接不存在](gone.md)\n[锚点不存在](#gone)\n[当前标题](#初始说明)\n')
  const result = check('C-DOC-02')
  assert.equal(result.status, 1)
  assert.deepEqual(result.rule.findings.map(({ line }) => line), [3, 4])
})

test('C-DOC-02 保留冻结失败报告对空结果的原始引用', t => {
  const { write, check } = fixture(t)
  const id = 'run-01234567-89ab-4def-8abc-0123456789ab'
  const directory = `evolution/runs/${id}`
  const report = '# 固定报告\n[机器结果](results.jsonl)\n'
  const digest = value => createHash('sha256').update(value).digest('hex')
  const manifest = (status, hash = digest('')) => JSON.stringify({
    run_id: id, status, results_sha256: hash, report_sha256: digest(report),
  })
  write(`${directory}/report.md`, report)
  write(`${directory}/run.yaml`, manifest('failed'))
  assert.equal(check('C-DOC-02').status, 0)
  write(`${directory}/run.yaml`, manifest('completed'))
  assert.equal(check('C-DOC-02').status, 1)
  write(`${directory}/run.yaml`, manifest('failed', digest('有原始结果')))
  assert.equal(check('C-DOC-02').status, 1)
  write(`${directory}/run.yaml`, manifest('cancelled'))
  assert.equal(check('C-DOC-02').status, 0)
  write(`${directory}/report.md`, report + '\n快照发生变化\n')
  assert.equal(check('C-DOC-02').status, 1)
})

const researchDocument = 'agents/research/dsh/workspace/references/imported.md'
const upstreamRef = 'a'.repeat(40)
function researchPatch(content, ref = upstreamRef) {
  return JSON.stringify([{ insert: [{ name: '/opt/dsh-managed/task-runtime.mjs', config: { kind: 'research', sourceDocuments: [{
    path: 'references/imported.md', url: `https://raw.githubusercontent.com/owner/project/${ref}/guide/README.md`,
    sha256: createHash('sha256').update(content).digest('hex'),
  }] } }] }])
}

test('C-DOC-02 按原生绑定解释固定上游链接，摘要漂移恢复本地校验', t => {
  const { write, check } = fixture(t)
  const content = '# 原文\n[上游兄弟文件](../guide.md)\n[本页](#原文)\n[本页路径](README.md#原文)\n'
  write('agents/research/harness.yaml', 'loadable_assets: { workspace: dsh/workspace, managed_root: dsh/managed, profile_patch: dsh/managed/research.patch.yml }\n')
  const patch = 'agents/research/dsh/managed/research.patch.yml'
  write(researchDocument, content)
  write(patch, researchPatch(content))
  assert.equal(check('C-DOC-02').status, 0)

  write(researchDocument, content + '\n改写字节\n')
  const changed = check('C-DOC-02').rule.findings
  assert.equal(changed[0].path, researchDocument)
  assert.match(changed[0].message, /SHA-256/)
  assert.deepEqual(changed.slice(1).map(item => item.line), [2, 4])

  write(researchDocument, content)
  write(patch, researchPatch(content, 'main'))
  assert.deepEqual(check('C-DOC-02').rule.findings.map(item => item.line), [2, 4])
})

test('C-DOC-02 固定上游保留同页锚点核对并限制提交与原生资产路径', t => {
  const { root, write, check } = fixture(t)
  const content = '# 原文\n[外链](https://example.invalid/guides.md)\n[越出提交](../../guide.md)\n[错误锚点](#gone)\n[错误本页锚点](README.md#gone)\n'
  const harness = profile => `loadable_assets: { workspace: dsh/workspace, managed_root: dsh/managed, profile_patch: ${profile} }\n`
  write('README.md', '# 本地\n[普通本地链接](missing.md)\n')
  write(researchDocument, content)
  write('agents/research/harness.yaml', harness('dsh/managed/research.patch.yml'))
  write('agents/research/dsh/managed/research.patch.yml', researchPatch(content))
  const result = check('C-DOC-02')
  assert.deepEqual(result.rule.findings.filter(item => item.path === 'README.md').map(item => item.line), [2])
  const snapshotFindings = result.rule.findings.filter(item => item.path === researchDocument)
  assert.deepEqual(snapshotFindings.map(item => item.line), [3, 4, 5])
  assert.match(snapshotFindings[0].message, /固定上游提交根/)
  assert.match(snapshotFindings[2].message, /标题或锚点/)

  write('agents/other/feed/research.patch.yml', researchPatch(content))
  symlinkSync(join(root, 'agents/other/feed'), join(root, 'agents/research/dsh/managed/imported'), 'dir')
  write('agents/research/harness.yaml', harness('dsh/managed/imported/research.patch.yml'))
  const linked = check('C-DOC-02').rule.findings.filter(item => item.path === researchDocument)
  assert.deepEqual(linked.map(item => item.line), [3, 4, 5])
  assert.match(linked[0].message, /相对链接目标/)
})

test('C-TEST-01 拒绝套件无法到达的测试', t => {
  const { write, check } = fixture(t)
  write('packages/tooling/hep-deploy/platform-support/test/reachable.test.mjs', '')
  write('platform/orphan.test.mjs', '')
  const result = check('C-TEST-01')
  assert.equal(result.status, 1)
  assert.deepEqual(result.rule.findings.map(({ path }) => path), ['platform/orphan.test.mjs'])
})

function recordReviewedQualityBaseline({ write, git, check }) {
  const { rule } = check('C-REV-01', '--inventory')
  const fingerprints = Object.fromEntries(rule.inventory.unexemptedFindings.map(item => [item.fingerprint, 1]))
  write('.hep/ratchet.json', JSON.stringify({ 'C-REV-01': rule.counts, 'C-REV-01.fingerprints': fingerprints }, null, 2) + '\n')
  git('add', '.')
  git('commit', '-qm', '记录受审历史测试基线', '-m', '固定已知缺陷的源码快照与指纹。')
  return rule.counts
}

test('C-REV-01 检测增加，自动下调基线，拒绝手工抬高计数', t => {
  const repo = fixture(t)
  const { root, write, git, check } = repo
  const nested = 'function check(value) { if (value) { if (value) { if (value) { if (value) { return true } } } } }\n'
  write('platform/service.mts', nested)
  assert.equal(recordReviewedQualityBaseline(repo)['max-depth'], 1)
  write('platform/service.mts', nested + nested.replace('function check(', 'function another('))
  const increased = check('C-REV-01')
  assert.equal(increased.status, 1)
  assert.equal(increased.rule.counts['max-depth'], 2)
  assert.equal(increased.rule.findings.filter(item => item.metric === 'max-depth').length, 2)
  assert.equal(increased.rule.findings.filter(item => item.metric === 'max-depth' && item.message.includes('新增质量问题')).length, 1)
  assert.ok(increased.rule.findings.some(item => item.path === '.hep/ratchet.json' && item.message.includes('max-depth 从基线 1 增至 2')))
  write('platform/service.mts', 'export const value = true\n')
  const reduced = check('C-REV-01')
  assert.equal(reduced.status, 0)
  assert.equal(reduced.rule.counts['max-depth'], 0)
  assert.ok(reduced.report.changedBaseline)
  git('add', '.hep/ratchet.json')
  git('commit', '-qm', '收紧嵌套深度基线', '-m', '移除嵌套链后以零项作为历史基线。')
  const counters = JSON.parse(readFileSync(join(root, '.hep/ratchet.json')))
  counters['C-REV-01']['max-depth'] = 2
  write('.hep/ratchet.json', JSON.stringify(counters))
  assert.equal(check('C-REV-01').status, 1)
})

test('C-REV-01 盘点保留基线内的位置并且不更新基线', t => {
  const repo = fixture(t)
  const { root, write, git, check } = repo
  const nested = 'export function evaluate(value) { if (value) { if (value) { if (value) { if (value) { return true } } } } }\n'
  write('platform/first.mts', nested)
  write('platform/second.mts', nested)
  assert.equal(recordReviewedQualityBaseline(repo)['max-depth'], 2)
  const baseline = readFileSync(join(root, '.hep/ratchet.json'), 'utf8')
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
  const issues = check('C-REV-01', '--inventory').rule.inventory.unexemptedFindings
  const forPath = path => Object.groupBy(issues.filter(row => row.path === path), row => row.metric)
  const exemption = (path, reason, expires) => ({ id: 'C-REV-01', path, reason, expires,
    findings: Object.fromEntries(Object.entries(forPath(path)).map(([metric, rows]) => [metric, rows.map(row => row.fingerprint)])) })
  write('.hep/check-exemptions.yaml', JSON.stringify([
    exemption('platform/second.mts', '有效豁免夹具', tomorrow),
    exemption('platform/first.mts', '过期豁免夹具', yesterday),
    { id: 'C-DOC-02', path: 'README.md', reason: '其他规则的过期豁免夹具', expires: yesterday },
  ]))
  const { status, rule, report } = check('C-REV-01', '--inventory')
  assert.equal(status, 0)
  assert.deepEqual(rule.findings, [])
  assert.equal(rule.inventory.baseline['max-depth'], 2)
  assert.ok(rule.inventory.unexemptedFindings.some(item => item.path === 'platform/first.mts' && item.metric === 'max-depth'))
  assert.equal(rule.inventory.byFile['platform/first.mts'], rule.inventory.unexempted)
  assert.equal(rule.inventory.exempted, rule.accepted.length)
  assert.ok(rule.inventory.exempted > 0)
  assert.equal(rule.inventory.total, rule.inventory.unexempted + rule.inventory.exempted)
  assert.equal(rule.inventory.expiredExemptions, 1)
  assert.equal(report.expiredExemptions.length, 1)
  assert.equal(report.source.commit, git('rev-parse', 'HEAD').trim())
  assert.equal(report.source.dirty, true)
  assert.match(report.source.worktreeSha256, /^[a-f0-9]{64}$/)
  assert.equal(report.changedBaseline, false)
  assert.equal(readFileSync(join(root, '.hep/ratchet.json'), 'utf8'), baseline)
})

test('C-REV-01 用 jscpd 检测新增重复块', t => {
  const { write, check } = fixture(t)
  const program = `export function report(values) {
    const normalized = values.map(value => String(value).trim());
    const sorted = normalized.filter(value => value.length > 0).sort();
    const rows = sorted.map((value, index) => ({ value, position: index + 1 }));
    const total = rows.reduce((count, row) => count + row.value.length, 0);
    return { rows, total, empty: rows.length === 0 };
  }\n`
  write('platform/first.mts', program)
  assert.equal(check('C-REV-01', '--init-ratchet').rule.counts['duplicate-blocks'], 0)
  write('platform/second.mts', program)
  const result = check('C-REV-01')
  assert.equal(result.status, 1)
  assert.ok(result.rule.findings.some(item => item.metric === 'duplicate-blocks'))
})

test('C-REV-01 核对同目录 TypeScript 编译字节后才避免重复计入产物', t => {
  const { write, check } = fixture(t)
  const ts = createRequire(join(project, 'scripts/check/package.json'))('typescript')
  const source = 'export function work(value: boolean) { if (value) { if (value) { if (value) { if (value) { return true } } } } }\n'
  const output = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: true,
  } }).outputText
  write('platform/work.ts', source)
  write('platform/work.mjs', output)
  assert.equal(check('C-REV-01', '--init-ratchet').rule.counts['max-depth'], 1)
  write('platform/work.mjs', output.replace('return true', 'return false'))
  const result = check('C-REV-01', '--inventory')
  assert.equal(result.status, 1)
  assert.equal(result.rule.counts['max-depth'], 2)
  assert.deepEqual(result.rule.findings.filter(item => item.metric === 'max-depth').map(item => item.path).sort(),
    ['platform/work.mjs', 'platform/work.ts'])
})

test('管理助手的质量回执只报告所选智能体并保持业务检查基线', async t => {
  const { root, write, check } = fixture(t)
  const baseline = '{}\n', signal = new AbortController().signal
  const source = `export function report(values: number[]) {
    const normalized = values.map(value => String(value).trim());
    const sorted = normalized.filter(value => value.length > 0).sort();
    const rows = sorted.map((value, index) => ({ value, position: index + 1 }));
    const total = rows.reduce((count, row) => count + row.value.length, 0);
    return { rows, total, empty: rows.length === 0 };
  }\n`
  write('.hep/ratchet.json', baseline)
  write('agents/alpha/report.ts', source)
  write('agents/bravo/other.ts', source)
  const report = await businessQuality(root, 'alpha', { offset: 0 }, signal)
  assert.equal(report.agent_id, 'alpha')
  assert.equal(report.repository_check, 'fail')
  assert.equal(report.counts['duplicate-blocks'], 1)
  assert.equal(report.agent_blocking_total, 1)
  assert.equal(report.blocking_total, 1)
  assert.equal(report.findings[0].blocking, true)
  assert.equal(report.findings[0].path, 'report.ts')
  assert.ok(report.findings[0].line)
  assert.doesNotMatch(JSON.stringify(report.findings), /bravo|other\.ts/)
  const expires = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
  const [finding] = check('C-REV-01', '--inventory').rule.inventory.unexemptedFindings
  write('.hep/check-exemptions.yaml', JSON.stringify([{ id: 'C-REV-01', path: finding.path,
    findings: { [finding.metric]: [finding.fingerprint] }, reason: '限期处理重复源码', expires }]))
  const waived = await businessQuality(root, 'alpha', { offset: 0 }, signal)
  assert.equal(waived.agent_blocking_total, 0)
  assert.equal(waived.blocking_total, 0)
  assert.deepEqual(waived.findings, [{ ...report.findings[0], blocking: false, exempt_until: expires }])
  assert.deepEqual(waived.counts, report.counts)
  assert.equal(readFileSync(join(root, '.hep/ratchet.json'), 'utf8'), baseline)
  write('agents/alpha/report.ts', source.replace('row.value.length', 'row.value.length + 1'))
  await assert.rejects(businessQuality(root, 'alpha', {
    offset: 24, expectedWorktree: waived.source.worktree_sha256,
  }, signal), /业务工作树已变化/)
})

test('C-REV-01 按指纹限制原文件新增发现，拒绝整路径豁免', t => {
  const { write, check } = fixture(t)
  const path = 'agents/a/depth.ts'
  const source = 'function nested(a) { if(a) { if(a) { if(a) { if(a) return a } } } }\n'
  write(path, source)
  const [finding] = check('C-REV-01', '--inventory').rule.inventory.unexemptedFindings
  const rule = { id: 'C-REV-01', path, reason: '限期拆分', expires: new Date(Date.now() + 86400000).toISOString().slice(0, 10) }
  write('.hep/check-exemptions.yaml', JSON.stringify([rule]))
  assert.throws(() => check('C-REV-01'), /问题指纹/)
  write('.hep/check-exemptions.yaml', JSON.stringify([{ ...rule, findings: { [finding.metric]: [finding.fingerprint] } }]))
  write(path, source + source.replace('nested', 'another'))
  const result = check('C-REV-01', '--inventory').rule
  assert.equal(result.accepted.length, 1)
  assert.ok(result.inventory.unexemptedFindings.some(item => item.metric === finding.metric && item.line === 2))
})

test('管理助手按任一端检索同智能体重复块', async t => {
  const { root, write } = fixture(t)
  const source = 'export function convert(values) {\n' + Array.from({ length: 9 }, (_, i) =>
    '  const value' + i + ' = values.map(value => String(value).trim()).slice(' + i + ')').join('\n') + '\n}\n'
  for (const name of ['a.ts', 'b.ts']) write('agents/alpha/' + name, source)
  for (const name of ['a.ts', 'b.ts']) {
    const result = await businessQuality(root, 'alpha', { offset: 0, path: name }, new AbortController().signal)
    assert.ok(result.findings.some(item => item.path === name && item.related_path === (name === 'a.ts' ? 'b.ts' : 'a.ts')))
  }
})

test('C-REV-01 对三种 TypeScript 声明扩展名采用同一源码度量范围', t => {
  const { write, check } = fixture(t)
  const declaration = `export interface Report {
    result: string;
    score: number;
    total: number;
    accepted: number;
    rejected: number;
    names: string[];
    notes: Record<string, string>;
    warnings: Array<{ name: string; level: 'info' | 'error'; reason: string }>;
    metrics: Record<string, { count: number; first: string; last: string }>;
    metadata: { source: string; version: string; labels: string[] };
  }\n`
  write('platform/first.ts', declaration)
  assert.equal(check('C-REV-01', '--init-ratchet').status, 0)
  for (const suffix of ['ts', 'mts', 'cts']) write(`platform/report.d.${suffix}`, declaration)
  const declarations = check('C-REV-01', '--changed')
  assert.equal(declarations.status, 0)
  assert.equal(declarations.rule.counts['duplicate-blocks'], 0)
  write('platform/second.ts', declaration)
  const source = check('C-REV-01', '--changed')
  assert.equal(source.status, 1)
  assert.ok(source.rule.findings.some(item => item.metric === 'duplicate-blocks'
    && [item.path, item.relatedPath].sort().join('|') === 'platform/first.ts|platform/second.ts'))
})

test('C-REV-01 用 Ruff 检测新增 Python 函数复杂度', t => {
  const { write, check } = fixture(t)
  write('platform/simple.py', 'def name():\n    return "sample"\n')
  assert.equal(check('C-REV-01', '--init-ratchet').rule.counts['ruff-complexity'], 0)
  const branches = Array.from({ length: 16 }, (_, index) => `    if code == ${index}:\n        return str(code)\n`)
  write('platform/simple.py', `def name(code):\n${branches.join('')}    return "sample"\n`)
  const result = check('C-REV-01')
  assert.equal(result.status, 1)
  assert.ok(result.rule.findings.some(item => item.metric === 'ruff-complexity'))
})

test('C-REV-01 冻结源码仅豁免登记的重复文件对，并校验旧源码摘要', t => {
  const { write, check } = fixture(t)
  assert.equal(check('C-REV-01', '--init-ratchet').status, 0)
  const old = 'platform/previous.ts', current = 'platform/current.ts', other = 'platform/other.ts'
  const common = `export function check(value) {
    if (value) {
      if (value.ready) {
        if (value.enabled) {
          if (value.available) { return { permitted: true, message: String(value.name).trim() } }
        }
      }
    }
    return { permitted: false, message: 'missing' }
  }\n`
  const extra = `export function totals(rows) {
    const lengths = rows.map(row => row.values.length)
    const min = Math.min(...lengths)
    const max = Math.max(...lengths)
    const sum = lengths.reduce((total, length) => total + length, 0)
    return { min, max, sum, average: sum / lengths.length }
  }\n`
  write(old, common + extra)
  write(current, common)
  write(other, extra)
  const register = (path, currentPath, content) => write('.hep/check-exemptions.yaml', JSON.stringify([{
    id: 'C-REV-01', path, reason: '旧编译器按摘要读取兼容源码', expires: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
    frozenCompatibility: { currentPath, sha256: createHash('sha256').update(content).digest('hex') },
  }]))
  const pair = (finding, a, b) => finding.metric === 'duplicate-blocks'
    && [finding.path, finding.relatedPath].sort().join('|') === [a, b].sort().join('|')
  for (const [frozen, canonical, content] of [[old, current, common + extra], [current, old, common]]) {
    register(frozen, canonical, content)
    const { rule } = check('C-REV-01')
    assert.ok(rule.accepted.some(f => pair(f, old, current)))
    assert.ok(rule.findings.some(f => f.path === frozen && f.metric === 'max-depth'))
    assert.ok(rule.findings.some(f => f.path === canonical && f.metric === 'max-depth'))
    assert.ok(rule.findings.some(f => pair(f, old, other)))
  }
  write(current, common + '// 已改变\n')
  const drift = check('C-REV-01')
  assert.equal(drift.status, 1)
  assert.match(drift.rule.findings[0].message, /冻结兼容源码.*摘要/)
  write('fixtures/current.ts', common)
  for (const path of ['fixtures/current.ts', 'platform/missing.ts']) {
    register(old, path, common + extra)
    const result = check('C-REV-01')
    assert.equal(result.status, 1)
    assert.match(result.rule.findings[0].message, /现行源码均须纳入 C-REV-01/)
  }
})

test('有效豁免仅覆盖登记路径，到期后恢复检查', t => {
  const { write, check } = fixture(t)
  const day = new Date().toISOString().slice(0, 10)
  write('README.md', '[缺失文件](gone.md)\n')
  const exempt = expires => `- id: C-DOC-02\n  path: README.md\n  reason: 迁移窗口验证\n  expires: "${expires}"\n`
  write('.hep/check-exemptions.yaml', exempt(day))
  const accepted = check('C-DOC-02')
  assert.equal(accepted.status, 0)
  assert.equal(accepted.rule.accepted.length, 1)
  write('.hep/check-exemptions.yaml', exempt('2020-01-01'))
  assert.equal(check('C-DOC-02').status, 1)
})
