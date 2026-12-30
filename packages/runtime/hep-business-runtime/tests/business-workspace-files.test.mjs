import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { assertBusinessWorkspaceRpc, assertBusinessWorkspaceTool, businessWorkspacePathError, loadedSkillReferenceRoot } from '../src/workspace-files.ts'

test('业务界面通过 Session 工作区读取文件与 Office 预览', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hep-workspace-files-'))
  const workspace = join(directory, 'project')
  const other = join(directory, 'neighbor')
  const attachment = join(other, 'sample.docx')
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await rm(directory, { recursive: true, force: true }) })
  await Promise.all([mkdir(workspace), mkdir(other)])
  await mkdir(join(workspace, 'resources'))
  await Promise.all([
    writeFile(join(workspace, 'index.html'), '<p>示例</p>'),
    writeFile(join(workspace, 'resources/figure.svg'), '<svg/>'),
    writeFile(attachment, '工作区外对照夹具'),
    symlink(other, join(workspace, 'another-directory')),
    symlink(join(other, 'unused'), join(workspace, 'unavailable-directory')),
  ])
  await ctx.plugin(LocalFileSystem, { cwd: workspace })
  const signal = new AbortController().signal
  const rpc = (operation, args) => assertBusinessWorkspaceRpc(ctx.fs, workspace, operation, args, signal)
  const refusal = { message: businessWorkspacePathError }

  await rpc('workspaceFiles/read', { path: 'index.html' })
  await rpc('workspaceFiles/readBytes', { path: 'resources/figure.svg', options: { baseFile: 'index.html' } })

  await assert.rejects(rpc('officeKit/render', { path: attachment }), refusal)
  await assert.rejects(rpc('workspaceFiles/stat', { path: 'another-directory/sample.docx' }), refusal)
  await assert.rejects(rpc('workspaceFiles/stat', { path: 'unavailable-directory/new-document.md' }), refusal)
  await assert.rejects(rpc('workspaceFiles/readBytes', { path: 'sample.docx', options: { baseFile: attachment } }), refusal)
})

test('原生 Skill 加载回执仅开放本地引用文件的原生只读工具', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hep-skill-files-'))
  const workspace = join(directory, 'project')
  const skills = join(directory, 'home', 'skills')
  const skill = join(skills, 'analysis')
  const references = join(skill, 'references')
  const reference = join(references, 'contract.md')
  const other = join(skills, 'other', 'references', 'contract.md')
  const entry = join(skill, 'SKILL.md')
  const link = join(references, 'linked.md')
  const dangling = join(references, 'dangling.md')
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await rm(directory, { recursive: true, force: true }) })
  await Promise.all([mkdir(workspace), mkdir(references, { recursive: true }), mkdir(join(other, '..'), { recursive: true })])
  await Promise.all([
    writeFile(reference, '合同内容'),
    writeFile(other, '另一 Skill 的合同'),
    writeFile(entry, '已由原生 Skill 工具加载'),
    symlink(other, link),
    symlink(join(references, 'missing.md'), dangling),
  ])
  await ctx.plugin(LocalFileSystem, { cwd: workspace })

  const args = { name: 'analysis' }
  const base = { kind: 'directory', path: skill }
  const receipt = { name: args.name, resourceBase: base }
  const root = loadedSkillReferenceRoot(skills, args, receipt)
  assert.equal(root, references)
  assert.equal(loadedSkillReferenceRoot(skills, args, { ...receipt, resourceBase: { ...base, host: 'remote' } }), undefined)
  assert.equal(loadedSkillReferenceRoot(skills, { name: '..' }, { name: '..', resourceBase: { ...base, path: join(skills, '..') } }), undefined)
  assert.equal(loadedSkillReferenceRoot(skills, { name: 'other' }, receipt), undefined)

  const signal = new AbortController().signal
  const refusal = { message: businessWorkspacePathError }
  const tool = (name, input, roots) => assertBusinessWorkspaceTool(ctx.fs, workspace, name, input, async () => workspace, signal, roots)
  await assert.rejects(tool('read', { file_path: reference }), refusal)
  const roots = new Set([root])
  await tool('read', { file_path: reference }, roots)
  for (const file_path of [entry, other, references, link, dangling, `${references}/../SKILL.md`]) {
    await assert.rejects(tool('read', { file_path }, roots), refusal)
  }
  await assert.rejects(tool('write', { file_path: reference }, roots), refusal)
  await assert.rejects(tool('glob', { path: references }, roots), refusal)
  await assert.rejects(assertBusinessWorkspaceRpc(ctx.fs, workspace, 'workspaceFiles/read', { path: reference }, signal), refusal)
})
