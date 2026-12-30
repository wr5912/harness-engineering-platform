import { resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { nativeMcpGroupIds } from '../../../host/hep-business-control/contracts/runtime-transport.ts'
import { businessSourceDigest, businessSourcePaths, sdkNativeMcpGroupIds } from './business.ts'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'
import { managedSdkRegistration } from './managed-sdk-registration.mts'
import { bindManagedSdkTarget } from './managed-sdk-target.mts'
import { resolveSource } from './source-contract.mts'

const program = resolve(import.meta.dirname, '../../../..')
const digest = /^sha256:[a-f0-9]{64}$/
const provider = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const subject = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/
const help = '内部实例登记入口 sdk-register --source 来源 --instance 实例 [--registration JSON]'
const requiredProviders = ['authentication', 'identityTrust']
const optionalProviders = ['riskAssessment', 'accessAuthorization']
const registrationKeys = new Set(['sourceDigest', 'subjectId', 'providerBindingRevision', 'nativeMcpGroupIds', ...requiredProviders, ...optionalProviders])

function registrationDetail(raw: string | undefined) {
  if (raw === undefined) return
  const value = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !registrationKeys.has(key))) {
    throw new Error('受控 SDK 登记参数无效')
  }
  const { sourceDigest, subjectId, providerBindingRevision, nativeMcpGroupIds: selected, ...bindings } = value
  const groups = selected === undefined ? [] : nativeMcpGroupIds(selected)
  if (![sourceDigest, providerBindingRevision].every(item => typeof item === 'string' && digest.test(item))
    || typeof subjectId !== 'string' || !subject.test(subjectId)
    || requiredProviders.some(kind => !Object.hasOwn(bindings, kind))
    || !groups || Object.values(bindings).some(id => typeof id !== 'string' || !provider.test(id))) {
    throw new Error('受控 SDK 登记参数无效')
  }
  return { sourceDigest, subjectId, providerBindingRevision, bindings, groups: [...groups].sort() }
}

function assertSdkGroupSelection(groups: string[], selection: NonNullable<ReturnType<typeof registrationDetail>>) {
  if (!isDeepStrictEqual(groups, selection.groups)) throw new Error('SDK 发布组与预览不一致，请重新预览')
  if (groups.length && !selection.bindings.accessAuthorization) throw new Error('SDK 发布组需要绑定防护策略提供方')
}

function parse(argv: string[]) {
  const { repo, args } = managedInstanceCommandArgs(argv, 'sdk-register', help)
  if (args.includes('--help')) return null
  const { values } = parseArgs({ args, options: {
    source: { type: 'string' }, instance: { type: 'string' }, registration: { type: 'string' },
  } })
  const { source, instance: name } = values
  if (!source?.startsWith('business:') || !/@[a-f0-9]{40}$/.test(source)) throw new Error('受控 SDK 登记需要固定 Git 提交')
  if (!name || name.length > 100 || !provider.test(name)) throw new Error('受控 SDK 实例名无效')
  return { repo, source, name, registration: registrationDetail(values.registration) }
}

async function register(root: string, input: NonNullable<ReturnType<typeof parse>>, signal: AbortSignal) {
  const source = resolveSource(input.source, { repo: root })
  if (source.profile !== 'sdk' || source.source_id !== input.source || source.source_ref !== `git:${input.source.slice(-40)}`) {
    throw new Error('受控 SDK 登记需要同一固定 Git 来源的 SDK Profile')
  }
  const profileSeed = source.native_home.profile_seed
  const sourceDigest = businessSourceDigest(businessSourcePaths(source))
  const groups = sdkNativeMcpGroupIds(root, profileSeed)
  const publication = groups.length ? { native_mcp_group_ids: groups } : {}
  const preview = { source_id: source.source_id, agent_id: source.agent_id, source_ref: source.source_ref, source_digest: sourceDigest, ...publication }
  const selection = input.registration
  if (!selection) return JSON.stringify(preview)
  if (selection.sourceDigest !== sourceDigest) throw new Error('SDK 来源摘要已变化，请重新预览')
  assertSdkGroupSelection(groups, selection)
  const bound = await bindManagedSdkTarget(program, root, input.name, source, signal, { createOnly: true })
  try {
    signal.throwIfAborted()
    if (!bound.workspace) throw new Error('缺少可用的工作区身份')
    assertSdkGroupSelection(sdkNativeMcpGroupIds(root, profileSeed), selection)
    const saved = { name: input.name, source_id: source.source_id, agent_id: source.agent_id, profile: 'sdk', status: 'stopped' }
    bound.registry.create(bound.directory, {
      ...managedSdkRegistration(root, input.name, bound, source), ...saved,
      home_directory: bound.home, sdk_registration_pending: true, port: null, base_url: null, web_base_path: null,
      business_control: { access_mode: 'authenticated', identity_mode: 'published', source_digest: sourceDigest,
        sdk_machine_subject_id: selection.subjectId, sdk_provider_binding_revision: selection.providerBindingRevision,
        provider_bindings: selection.bindings, ...publication },
    })
    return JSON.stringify({ ...saved, ...publication })
  } finally { bound.release() }
}

if (import.meta.main) await runManagedInstanceCli({ help, parse, execute: register })
