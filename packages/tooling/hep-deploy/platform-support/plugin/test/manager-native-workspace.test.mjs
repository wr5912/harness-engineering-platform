import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import test from 'node:test'

test('真实宿主管理 cwd 保留两个 Git 子仓、原生管理 Skill 和写入归属', t => {
  const directory = mkdtempSync(join(tmpdir(), 'native-manager-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const manager = join(directory, '改名后的空间')
  const data = join(manager, 'data'), business = join(manager, 'business')
  const home = join(directory, 'manager-home'), shared = join(directory, 'shared-agents')
  const skill = '.agents/skills/task/SKILL.md', native = join(home, 'skills/task/SKILL.md')
  for (const repo of [directory, data, business]) {
    mkdirSync(repo, { recursive: true })
    const init = spawnSync('git', ['-C', repo, 'init', '-q'])
    assert.equal(init.status, 0, init.stderr.toString())
  }
  for (const [path, source] of [[join(directory, skill), 'developer'], [native, 'manager']]) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `---\nname: task\ndescription: 来源核对\n---\n${source}\n`)
  }
  const require = createRequire(import.meta.url)
  const sdk = createRequire(require.resolve('@deepseek-ai/dsh-api-session-controller'))
  const moduleUrl = name => JSON.stringify(pathToFileURL(sdk.resolve(name)).href)
  const script = `
    import { Context } from ${moduleUrl('@deepseek-ai/cordis')}
    import { SkillRegistry } from ${moduleUrl('@deepseek-ai/dsh-skill')}
    import { FileSystemSkillProvider } from ${moduleUrl('@deepseek-ai/dsh-skill-filesystem')}
    import { statSync, writeFileSync } from 'node:fs'
    import { execFileSync } from 'node:child_process'
    const ctx = new Context()
    new SkillRegistry(ctx, {})
    let fs
    ctx.skills.registerProvider(control => fs = new FileSystemSkillProvider(ctx, control, {watch:false}))
    try {
      const cwd = process.cwd()
      const skill = await ctx.skills.get('task', {cwd})
      const repos = ['business','data'].map(p => execFileSync('git',['-C',p,'rev-parse','--show-toplevel'],{encoding:'utf8'}).trim())
      writeFileSync('business/accepted', 'readback')
      console.log(JSON.stringify({cwd,ino:statSync(cwd).ino, path:skill.path, content:skill.content, repos}))
    } finally { await fs.dispose(); await ctx.fiber.dispose() }
  `
  // 从带空格和中文的访问路径加载部署入口。
  const tooling = join(directory, '程序 命令')
  symlinkSync(fileURLToPath(new URL('../../../', import.meta.url)), tooling, 'dir')
  const launch = pathToFileURL(join(tooling, 'manager-workspace-mount.mts')).href
  const entry = 'import { launchManager } from ' + JSON.stringify(launch) + '; launchManager(process.argv.slice(1))'
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', entry, '--',
    process.execPath, '--input-type=module', '-e', script], {
    cwd: manager, env: { ...process.env, DSH_HOME: home, DSH_AGENTS_HOME: shared }, encoding: 'utf8', timeout: 30000,
  })
  assert.equal(result.status, 0, result.stderr)
  const observed = JSON.parse(result.stdout)
  assert.equal(observed.cwd, manager)
  assert.equal(observed.ino, statSync(manager).ino)
  assert.equal(observed.path, native)
  assert.match(observed.content, /manager/)
  assert.deepEqual(observed.repos, [business, data])
  assert.equal(readFileSync(join(business, 'accepted'), 'utf8'), 'readback')
  assert.equal(statSync(join(directory, '.git')).isDirectory(), true)
})
