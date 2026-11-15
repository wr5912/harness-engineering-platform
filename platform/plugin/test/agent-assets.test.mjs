import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'

const repo = new URL('../../../', import.meta.url).pathname
const plugin = new URL('../', import.meta.url).pathname
const temporaryBuild = mkdtempSync(join(tmpdir(), 'agent-assets-build-'))
for (const entry of ['asset-diff', 'index']) await build({ entryPoints: [join(plugin, `src/agents/${entry}.ts`)], outfile: join(temporaryBuild, `${entry}.mjs`), bundle: true, platform: 'node', format: 'esm', external: ['@deepseek-ai/dsh-client-connection'] })
const { readAssetDiff, readFixedAsset } = await import(`file://${temporaryBuild}/asset-diff.mjs`)
const { createAgentsHandler } = await import(`file://${temporaryBuild}/index.mjs`)
const first = 'EXP-first-agent-001-r111111111111', second = 'EXP-first-agent-002-r222222222222'
function write(file, body) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body) }
function git(root, args) { const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim() }
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agent-assets-fixture-'))
  write(join(root, `evolution/experiments/${first}/change.yaml`), `agent_id: first-agent\nbaseline_ref: none:first-experiment\n`)
  write(join(root, `evolution/experiments/${first}/candidate/keep.md`), 'same\n')
  write(join(root, `evolution/experiments/${first}/candidate/change.md`), 'old\n')
  write(join(root, `evolution/experiments/${first}/candidate/remove.md`), 'removed\n')
  git(root, ['init']); git(root, ['config', 'user.name', 'Test']); git(root, ['config', 'user.email', 'test@example.invalid']); git(root, ['add', '.']); git(root, ['commit', '-m', 'fixture'])
  const commit = git(root, ['rev-parse', 'HEAD'])
  write(join(root, `evolution/experiments/${second}/change.yaml`), `agent_id: first-agent\nbaseline_ref: git:${commit}\nparent_experiment_id: ${first}\n`)
  write(join(root, `evolution/experiments/${second}/candidate/keep.md`), 'same\n')
  write(join(root, `evolution/experiments/${second}/candidate/change.md`), 'new\n')
  write(join(root, `evolution/experiments/${second}/candidate/add.md`), 'added\n')
  return { root, commit }
}
function success(result) { assert.equal(result.ok, true, JSON.stringify(result)); return result.value }

test('固定 Baseline 的增删改和单文件补丁来自实际 Git，比较保持只读', async () => {
  const { root, commit } = fixture()
  try {
    const before = git(root, ['status', '--porcelain'])
    const value = success(await readAssetDiff(root, { experiment_id: second, path: 'change.md' }))
    assert.equal(value.left.source, `git:${commit}`)
    assert.deepEqual(value.summary, { added: 1, removed: 1, modified: 1, unchanged: 1 })
    assert.match(value.selected.diff, /-old\n\+new/)
    assert.equal(git(root, ['status', '--porcelain']), before)
    write(join(root, `evolution/experiments/${first}/candidate/change.md`), 'later working change\n')
    const fixed = success(await readAssetDiff(root, { experiment_id: second, path: 'change.md' }))
    assert.equal(fixed.selected.before, 'old\n')
    const working = success(await readAssetDiff(root, { experiment_id: second, against: first, path: 'change.md' }))
    assert.equal(working.selected.before, 'later working change\n')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('同 Agent 比较排除环境凭据与依赖，首版空 Baseline 和二进制可说明', async () => {
  const { root } = fixture()
  try {
    write(join(root, `evolution/experiments/${second}/candidate/.env`), 'private-environment')
    write(join(root, `evolution/experiments/${second}/candidate/local.llm-api-key`), 'private')
    write(join(root, `evolution/experiments/${second}/candidate/node_modules/package.js`), 'dependency')
    write(join(root, `evolution/experiments/${second}/candidate/icon.bin`), Buffer.from([0, 1, 2]))
    const value = success(await readAssetDiff(root, { experiment_id: second, against: first, path: 'icon.bin' }))
    assert.equal(value.selected.kind, 'binary')
    assert.equal(value.files.some(file => /\.env|llm-api-key|node_modules/.test(file.path)), false)
    assert.equal(success(await readAssetDiff(root, { experiment_id: first })).summary.added, 3)
    write(join(root, 'evolution/experiments/EXP-other-agent-001-r333333333333/change.yaml'), 'agent_id: other-agent\n')
    assert.equal((await readAssetDiff(root, { experiment_id: second, against: 'EXP-other-agent-001-r333333333333' })).ok, false)
    assert.equal((await readAssetDiff(root, { experiment_id: second, path: '../../outside' })).ok, false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('差异预览脱敏、符号链接与取消边界', async () => {
  const { root } = fixture()
  try {
    const secret = ['sk', 'a'.repeat(32)].join('-')
    write(join(root, `evolution/experiments/${second}/candidate/change.md`), `new\nAPI_KEY=${secret}\n`)
    const value = success(await readAssetDiff(root, { experiment_id: second, path: 'change.md' }))
    assert.equal(JSON.stringify(value).includes(secret), false)
    symlinkSync('/etc/passwd', join(root, `evolution/experiments/${second}/candidate/link.txt`))
    assert.equal((await readAssetDiff(root, { experiment_id: second })).error.code, 'path_rejected')
    const signal = AbortSignal.abort()
    assert.equal((await readAssetDiff(root, { experiment_id: second }, signal)).error.code, 'aborted')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('同一资产树在 Git 和目录递归顺序不同时仍具有相同来源摘要', async () => {
  const { root } = fixture()
  try {
    write(join(root, `evolution/experiments/${first}/candidate/a/z.md`), 'nested\n')
    write(join(root, `evolution/experiments/${first}/candidate/a-b.md`), 'sibling\n')
    git(root, ['add', `evolution/experiments/${first}`]); git(root, ['commit', '-m', 'ordered assets'])
    const commit = git(root, ['rev-parse', 'HEAD'])
    write(join(root, `evolution/experiments/${first}/change.yaml`), `agent_id: first-agent\nbaseline_ref: git:${commit}\nparent_experiment_id: ${first}\n`)
    const value = success(await readAssetDiff(root, { experiment_id: first }))
    assert.deepEqual(value.summary, { added: 0, removed: 0, modified: 0, unchanged: 5 })
    assert.equal(value.left.digest, value.right.digest)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('中文与 emoji 按 UTF-8 字节预算完整截断，截断标记依据脱敏后文本', async () => {
  const { root } = fixture()
  try {
    write(join(root, `evolution/experiments/${second}/candidate/change.md`), '中文🙂'.repeat(30000))
    const value = success(await readAssetDiff(root, { experiment_id: second, path: 'change.md' }))
    assert.equal(value.selected.truncated, true)
    assert.ok(Buffer.byteLength(value.selected.after, 'utf8') <= 128 * 1024)
    assert.equal(value.selected.after.includes('\uFFFD'), false)
    assert.ok('中文🙂'.repeat(30000).startsWith(value.selected.after))
    write(join(root, `evolution/experiments/${second}/candidate/large.json`), JSON.stringify({ api_key: '仅用于测试脱敏后的长度'.repeat(10000) }))
    const redacted = success(await readAssetDiff(root, { experiment_id: second, path: 'large.json' }))
    assert.equal(redacted.selected.truncated, false)
    assert.match(redacted.selected.after, /已隐藏/)
    assert.ok(Buffer.byteLength(redacted.selected.after) < 100)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('固定资产读取核对来源身份并保持只读，不受后续工作树变更影响', async () => {
  const { root, commit } = fixture()
  try {
    const payload = { agent_id: 'first-agent', experiment_id: first, ref: `git:${commit}` }
    write(join(root, `evolution/experiments/${first}/candidate/change.md`), 'dirty working tree\n')
    const before = git(root, ['status', '--porcelain'])
    const listing = success(await readFixedAsset(root, payload))
    assert.equal(listing.commit, commit); assert.equal(listing.files.length, 3)
    assert.match(listing.candidate_digest, /^[a-f0-9]{64}$/)
    assert.equal(listing.candidate_digest_basis, 'git-object-path-mode')
    assert.match(listing.notes.join('\n'), /不能与.*candidate_sha256/)
    const value = success(await readFixedAsset(root, { ...payload, path: 'change.md' }))
    assert.equal(value.selected.content, 'old\n'); assert.equal(value.selected.kind, 'text')
    assert.match(value.selected.sha256, /^[a-f0-9]{64}$/)
    assert.equal(value.candidate_digest, listing.candidate_digest)
    assert.equal(git(root, ['status', '--porcelain']), before)
    for (const input of [{ agent_id: 'other-agent' }, { ref: 'HEAD' }, { path: '../change.yaml' }, { path: '/etc/passwd' }, { path: 'a/../change.md' }, { path: 'a\\b' }]) {
      assert.equal((await readFixedAsset(root, { ...payload, ...input })).error.code, 'invalid_request')
    }
    assert.equal((await readFixedAsset(root, { ...payload, path: 'missing.md' })).error.code, 'not_found')
    assert.equal((await readFixedAsset(root, { ...payload, ref: `git:${'f'.repeat(40)}` })).error.code, 'baseline_unavailable')
    assert.equal((await readFixedAsset(root, payload, AbortSignal.abort())).error.code, 'aborted')
    write(join(root, `evolution/experiments/${first}/change.yaml`), 'agent_id: other-agent\n')
    git(root, ['add', '.']); git(root, ['commit', '-m', 'mismatched identity'])
    assert.equal((await readFixedAsset(root, { ...payload, ref: `git:${git(root, ['rev-parse', 'HEAD'])}` })).error.code, 'invalid_request')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('固定资产排除凭据并明确二进制、过大和截断文本，不跟随符号链接', async () => {
  const { root } = fixture()
  try {
    const candidate = join(root, `evolution/experiments/${first}/candidate`)
    const secret = ['sk', 'c'.repeat(32)].join('-')
    for (const path of ['.env', '.env.local', 'local.llm-api-key', 'node_modules/ignored.js']) write(join(candidate, path), 'excluded')
    write(join(candidate, 'token.txt'), `API_KEY=${secret}\n`)
    write(join(candidate, 'binary.bin'), Buffer.from([0, 1, 2]))
    write(join(candidate, 'text.txt'), '中文🙂'.repeat(30000))
    write(join(candidate, 'large.txt'), 'x'.repeat(1024 * 1024 + 1))
    git(root, ['add', '.']); git(root, ['commit', '-m', 'bounded assets'])
    const payload = { agent_id: 'first-agent', experiment_id: first, ref: `git:${git(root, ['rev-parse', 'HEAD'])}` }
    const listing = success(await readFixedAsset(root, payload))
    assert.equal(listing.files.some(file => /\.env|llm-api-key|node_modules/.test(file.path)), false)
    assert.equal((await readFixedAsset(root, { ...payload, path: '.env' })).error.code, 'invalid_request')
    assert.equal(JSON.stringify(success(await readFixedAsset(root, { ...payload, path: 'token.txt' }))).includes(secret), false)
    const binary = success(await readFixedAsset(root, { ...payload, path: 'binary.bin' })).selected
    assert.equal(binary.kind, 'binary'); assert.equal(binary.content, null)
    const large = success(await readFixedAsset(root, { ...payload, path: 'large.txt' })).selected
    assert.equal(large.kind, 'oversize'); assert.equal(large.content, null); assert.equal(large.truncated, true)
    const text = success(await readFixedAsset(root, { ...payload, path: 'text.txt' })).selected
    assert.equal(text.kind, 'text'); assert.equal(text.truncated, true)
    assert.ok(Buffer.byteLength(text.content, 'utf8') <= 128 * 1024); assert.equal(text.content.includes('\uFFFD'), false)
    symlinkSync('/etc/passwd', join(candidate, 'link.txt'))
    git(root, ['add', '.']); git(root, ['commit', '-m', 'reject links'])
    assert.equal((await readFixedAsset(root, { ...payload, ref: `git:${git(root, ['rev-parse', 'HEAD'])}` })).error.code, 'path_rejected')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

const originalEnvironment = { ...process.env }
let savedEnvironment
let isolatedHome
test.beforeEach(() => {
  savedEnvironment = { ...process.env }
  for (const name of Object.keys(process.env)) if (/^(?:HARNESS_|HEP_|DSH_|XDG_)/.test(name) || /(?:_API_KEY|_TOKEN)$/.test(name)) delete process.env[name]
  for (const name of ['HEP_NODE', 'HEP_PYTHON', 'HARNESS_NODE', 'HARNESS_PYTHON']) if (originalEnvironment[name]) process.env[name] = originalEnvironment[name]
  isolatedHome = mkdtempSync(join(tmpdir(), 'agent-assets-environment-'))
  process.env.HOME = isolatedHome
  process.env.XDG_CONFIG_HOME = join(isolatedHome, '.config')
})
test.afterEach(() => {
  rmSync(isolatedHome, { recursive: true, force: true })
  for (const name of Object.keys(process.env)) delete process.env[name]
  Object.assign(process.env, savedEnvironment)
})
function createFixture() {
  const root = mkdtempSync(join(tmpdir(), 'retired-agent-fixture-'))
  const business = join(root, 'business-agents')
  process.env.HARNESS_PROGRAM_ROOT = repo
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_BUSINESS_AGENTS_ROOT = business
  process.env.HOME = join(root, '.fixture-home')
  process.env.XDG_CONFIG_HOME = join(root, '.fixture-config')
  process.env.HARNESS_MANAGER_DSH_HOME = join(root, '.manager-home')
  for (const path of [process.env.HOME, process.env.HARNESS_MANAGER_DSH_HOME]) mkdirSync(path, { recursive: true })
  write(join(root, 'config/repositories.json'), JSON.stringify({ repositories: [{id: 'business-agents', path: business}] }))
  write(join(business, 'manifest.yaml'), 'agents:\n- {agent_id: daily-assistant, path: agents/daily-assistant, status: active}\n')
  write(join(business, 'agents/daily-assistant/harness.yaml'), 'agent: {id: daily-assistant, name: 已有业务}\n')
  git(business, ['init']); git(business, ['config', 'user.name', 'Fixture']); git(business, ['config', 'user.email', 'fixture@example.invalid'])
  git(business, ['config', 'core.hooksPath', '/dev/null']); git(business, ['config', 'commit.gpgSign', 'false'])
  git(business, ['add', '.']); git(business, ['commit', '-m', '固定业务资产'])
  return root
}
function tree(root) {
  return readdirSync(root, { recursive: true }).filter(path => !path.split('/').includes('.git')).sort().map(path => {
    const file = join(root, path)
    try { return [path, readFileSync(file).toString('base64')] }
    catch (error) { if (error.code !== 'EISDIR') throw error; return [path, 'directory'] }
  })
}
const input = { agent_id: 'daily-assistant', name: '日常工作助手', description: '帮助整理日常工作事项。', role: '根据用户给定事项整理待办清单。' }
async function retired(root, payload, signal = new AbortController().signal) {
  const result = await createAgentsHandler(root)('new', payload, signal)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, signal.aborted ? 'aborted' : 'retired')
  if (!signal.aborted) assert.match(result.error.message, /business-agents.*Git tag/)
  return result
}

test('本地 CLI 的 new 与页面入口一致明确停用，不创建或覆盖业务资产', () => {
  const root = createFixture()
  try {
    const before = tree(root)
    const result = spawnSync(process.execPath, ['--experimental-transform-types', join(plugin, 'src/agents/cli.ts'), 'new', '--asset-root', root, '--input', '-'], {
      cwd: repo, input: JSON.stringify({...input, evaluation_cases: [{id: 'U-CLI-001', title: '整理', inputs: '两件事项', expected_behavior: '列出两件事项'}]}), encoding: 'utf8', env: {...process.env},
    })
    assert.equal(result.status, 1, result.stderr)
    assert.equal(JSON.parse(result.stdout).error.code, 'retired')
    assert.deepEqual(tree(root), before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('页面与助手的 new 回执说明业务仓入口，角色和 Case 不进入数据仓', async () => {
  const root = createFixture()
  try {
    const before = tree(root)
    await retired(root, {...input, evaluation_cases: [{id: 'U-CHAT-001', title: '事项', inputs: '两件事项', expected_behavior: '依据给定信息', fast: true}]})
    assert.deepEqual(tree(root), before)
    assert.equal(existsSync(join(root, 'agents')), false)
    assert.equal(existsSync(join(root, '.local/instances')), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('旧研究目录存在时 new 仍明确停用，不改写已有版本或业务 Harness', async () => {
  const root = createFixture()
  try {
    write(join(root, 'evolution/experiments/EXP-daily-assistant-001-m-raaaaaaaaaaaa/change.yaml'), 'agent_id: daily-assistant\n')
    const before = tree(root)
    await retired(root, input)
    assert.deepEqual(tree(root), before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('停用创建不再解析业务 Case 或生成临时资产，非法 Case 也不落盘', async () => {
  const root = createFixture()
  try {
    const before = tree(root), business = {id: 'U-ASSET-001', title: '分页', inputs: '读取分页', expected_behavior: '完整结果'}
    const cases = [
      [{...business, id: 'U-IDENTITY-001'}], [{...business, id: 'U-ROLE-001'}], [business, business],
      [{...business, title: '分页\n额外标题'}], [{...business, expected_behavior: '结果\n# 额外标题'}],
      Array.from({length: 31}, (_, i) => ({...business, id: `U-BUSINESS-${String(i + 1).padStart(3, '0')}`})),
      [{...business, inputs: '设备'.repeat(5000)}],
      ...['CHAT-GREET', 'U-ASSET-PAGES-001', 'U-CHAT-GREET', 'U-ASSET-000', 'U-ASSET-1', 'U-ASSET-1000', 'U-ASSET2-001', 'U-NEW-001', 'U-XXX-001'].map(id => [{...business, id}]),
    ]
    for (const evaluation_cases of cases) await retired(root, {...input, evaluation_cases})
    assert.deepEqual(tree(root), before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('停用 new 不把多轮 Case 写成任何当前或研究评测文件', async () => {
  const root = createFixture()
  try {
    const before = tree(root)
    await retired(root, {...input, evaluation_cases: [{id: 'U-CHAT-001', title: '跨轮记忆', inputs: ['请记住编号 A-17。\n本轮不结算。', '刚才的编号是什么？'], expected_behavior: '第二轮准确回答 A-17。'}]})
    assert.deepEqual(tree(root), before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('无效 ID、凭据样式、取消及并发 new 均不写资产且回执不暴露输入', async () => {
  const root = createFixture()
  try {
    const before = tree(root), secret = ['sk', 'b'.repeat(32)].join('-')
    await retired(root, {...input, agent_id: '../outside'})
    const response = await retired(root, {...input, role: secret})
    assert.equal(JSON.stringify(response).includes(secret), false)
    await retired(root, input, AbortSignal.abort())
    await Promise.all([retired(root, input), retired(root, input)])
    assert.deepEqual(tree(root), before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

process.on('exit', () => rmSync(temporaryBuild, { recursive: true, force: true }))
