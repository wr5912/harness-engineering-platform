import { join } from 'node:path'
import type { SdkControlConnection } from './sdk-control-client.mts'

export type SdkControlProfile = SdkControlConnection & { controlRoot: string; workspace?: string; nativeTools?: boolean; runtimeKind?: 'standalone-dsh' }

export function sdkControlProfilePatch(config: SdkControlProfile, plugin: string) {
  return [
    { id: 'tool-registry-native', disabled: config.nativeTools !== true },
    ...['tool-registry-ptc', 'schedule', 'tool-schedule', 'tool-plugin-manager', 'tool-skill', 'time-context']
      .map(id => ({ id, disabled: true })),
    { id: 'agent-instructions', disabled: !config.workspace, config: { instructionFileCandidates: ['AGENTS.md'],
      localInstructionFileCandidates: [], maxBytes: 65_536, maxSourceBytes: 65_536 } },
    { insert: [{ id: 'hep-sdk-control', name: plugin, config }] },
    { id: 'sdk-jsonrpc-server', inject: ['sdkAppStartup', 'loader', 'sdkBusinessControlReady'], config: { maxTokensAsSuccess: false } },
  ]
}

export function projectSdkControl(source: SdkControlConnection & { controlRoot: string },
  directory: string, config: { workspace?: string; nativeTools?: boolean; runtimeKind?: 'standalone-dsh' } = {}) {
  const control = { operationId: source.operationId, socketPath: '/opt/harness-sdk-control/control.sock',
    capabilityFile: '/opt/harness-sdk-control/capability' }
  const controlRoot = '/opt/hep-sdk-r02'
  const patchFile = '/opt/harness-sdk/control.patch.json'
  const patchSource = join(directory, 'control.patch.json')
  const patch = sdkControlProfilePatch({ ...control, ...config, controlRoot }, 'file:///opt/dsh-adapter/sdk-control-plugin.mts')
  const mounts = [
    { source: source.socketPath, target: control.socketPath },
    { source: source.capabilityFile, target: control.capabilityFile },
    { source: source.controlRoot, target: controlRoot },
    { source: patchSource, target: patchFile },
  ]
  return { control, patch, patchFile, patchSource, mounts }
}
