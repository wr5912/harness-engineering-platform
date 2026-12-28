import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { buildManagedLaunchPlan, managedWorkspaceReport } from './managed-instance-launch-report.mts'

function input() {
  return { name: 'zz-test-plan', mode: 'verification', purpose: 'eval', port: 31890, project: 'workspace-instance', containerName: 'workspace-instance-dsh',
    stateDir: '/tmp/测试实例', workspacePath: '/work/harness/workspace', basePath: '/assistant/', webAdapter: '/fixture/dsh-web',
    targetPreset: 'fixture', sessionPreset: 'fixture', source: { source_id: 'business:fixture', source_kind: 'business', agent_id: 'fixture' },
    image: { local_image_tag: 'test-runtime', build_fingerprint: 'fixture', image_id: 'sha256:' + 'a'.repeat(64) }, lanAccess: true,
    publicAccess: true, skipNotice: true, analysis: false, nativeMcp: true, harnessRuntime: true, writable: false, mountDependencies: false,
    environment: { required: ['A_KEY'], optional: ['B_NAME'], missing: ['A_KEY'], sources: { B_NAME: 'deployment' }, changes: ['B_NAME'] },
    modelPolicy: { default: { provider: 'fixture', model: 'fixture', reasoningEffort: 'off' } },
  }
}

test('当前正常预览保持 Web 路径、配置名和只读装载能力', () => {
  const plan = buildManagedLaunchPlan(input())
  assert.equal(plan.schema_version, '2.1')
  assert.equal(plan.base_url, 'http://127.0.0.1:31890/assistant/')
  assert.equal(plan.listen_host, '0.0.0.0')
  assert.equal(plan.network, 'host (0.0.0.0, LAN exposed)')
  assert.match(plan.risk, /Host\/Origin 防护已关闭/)
  assert.match(plan.web_cold_start, /选择工作区/)
  assert.equal(plan.workspace_mode, 'read-only')
  assert.deepEqual(plan.mounts.map(item => item.container), ['/work/harness/workspace', '/opt/dsh-presets', '/opt/dsh-managed', '/opt/harness-native-mcp', '/opt/harness-candidate'])
  assert.deepEqual(plan.required_env_names, ['A_KEY'])
  assert.deepEqual(plan.missing_env_names, ['A_KEY'])
  assert.deepEqual(plan.optional_env_names, ['B_NAME'])
  assert.equal(plan.business_control, undefined)
})

test('闭环业务预览和实际登记复用工作区回执，且只暴露必要字段', () => {
  const state = input()
  state.source.source_ref = 'git:' + 'b'.repeat(40)
  state.source.fixture_private = 'synthetic-private-value'
  Object.assign(state, { basePath: '/agents/fixture/instances/zz-test-plan/', workspacePath: '/work/project', projectPath: 'workspace/project',
    writable: true, lanAccess: false, publicAccess: false,
    business: { runtime_generation: 'bound', source_digest: 'source', feedback_mode: true, provider_bindings: { riskAssessment: null },
      shared_secret: 'synthetic-private-value' } })
  const plan = buildManagedLaunchPlan(state), output = managedWorkspaceReport(state)
  assert.equal(plan.network, 'private bridge (host port 127.0.0.1 only)')
  assert.equal(plan.base_url, undefined)
  assert.deepEqual(plan.business_control, { runtime_generation: 'bound', source_digest: 'source', feedback_mode: true,
    provider_bindings: { riskAssessment: null }, scheduling_supported: true })
  assert.equal(plan.source_ref, state.source.source_ref)
  assert.equal(plan.workspace_mode, 'workspace-write')
  assert.equal(plan.project_workspace_host_sha256, 'sha256:' + createHash('sha256').update('/tmp/测试实例/project-workspace').digest('hex'))
  assert.equal(plan.project_workspace_host_sha256, output.capability.project_workspace_host_sha256)
  assert.deepEqual(plan.mounts.at(-1), { container: '/work/project', mode: 'rw' })
  assert.match(output.hint, /自动登记固定工作区/)
  assert.ok(!JSON.stringify(plan).includes('synthetic-private-value'))
})

test('归因预览只声明只读分析工作区', () => {
  const plan = buildManagedLaunchPlan({ ...input(), analysis: true, lanAccess: false, publicAccess: false, workspacePath: '/work/evaluation-run' })
  assert.equal(plan.grading_material_mounted, true)
  assert.equal(plan.listen_host, '127.0.0.1')
  assert.deepEqual(plan.mounts, [{ container: '/work/evaluation-run', mode: 'ro' }])
  assert.equal(plan.workspace_path, '/work/evaluation-run')
  assert.equal(plan.project_workspace_persistent, false)
  assert.equal(plan.project_workspace_host_sha256, undefined)
})
