import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { assertBusinessWorkspaceRpc, assertBusinessWorkspaceTool, businessWorkspacePathError } from '../src/business-control/workspace-files.ts'

test('业务原生预览和模型文件工具使用同一个实例目录边界', async t => {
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
  const tool = (name, args) => assertBusinessWorkspaceTool(ctx.fs, workspace, name, args, async () => workspace, signal)
  const refusal = { message: businessWorkspacePathError }

  await rpc('workspaceFiles/read', { path: 'index.html' })
  await rpc('workspaceFiles/readBytes', { path: 'resources/figure.svg', options: { baseFile: 'index.html' } })
  await tool('write', { file_path: 'new-document.md' })
  await tool('office_render', { input: 'received.docx' })

  await assert.rejects(rpc('officeKit/render', { path: attachment }), refusal)
  await assert.rejects(rpc('workspaceFiles/stat', { path: 'another-directory/sample.docx' }), refusal)
  await assert.rejects(rpc('workspaceFiles/readBytes', { path: 'sample.docx', options: { baseFile: attachment } }), refusal)
  await assert.rejects(tool('read', { file_path: attachment }), refusal)
  await assert.rejects(tool('write', { file_path: 'unavailable-directory/new-document.md' }), refusal)
  await assert.rejects(tool('office_recalculate', { input: attachment }), refusal)
})
