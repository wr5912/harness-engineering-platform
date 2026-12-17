import { existsSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { programIoEntry } from '../../../host/hep-context/contracts/program-io.ts'

export function evaluationIoEntry(root: string) {
  return programIoEntry(root, 'evaluation-io')
}

const adapterSources = ['dsh-eval.mts', 'dsh-dev.mts', 'evaluation-workspace.mts', 'evaluation-input.mts', 'source-contract.mts',
  'evaluation-execution-runtime.mts', 'evaluation-execution-evidence.mts', 'evaluation-driver-evidence.mts', 'evaluation-instance.mts',
  'evaluation-implementation.mts', 'run-record.mts', 'run-record-files.mts', 'run-record-policy.mts',
  'scenario-analysis.mts', 'scenario-analysis-process.mts', 'version-source.mts', 'mcp-fixture.mts', 'dsh-eval-api.mjs', 'dsh-eval-browser.mjs', 'dsh-eval-common.mjs',
  'harness-runtime.mts', 'business.ts', 'managed-launch-workspace.mts', 'managed-launch-dependencies.mts', 'managed-launch-request.mts', 'managed-launch-presets.mts',
  'managed-instance-cli.mts', 'managed-instance-up.mts', 'managed-instance-up-execution.mts', 'managed-instance-reload.mts', 'managed-instance-reload-snapshot.mts',
  'managed-instance-target.mts', 'managed-instance-host-lock.mts', 'managed-instance-environment.mts', 'managed-instance-ports.mts',
  'managed-instance-launch-confirmation.mts', 'managed-instance-confirmation-json.mts', 'managed-instance-launch-image.mts',
  'managed-instance-launch-report.mts', 'managed-instance-start.mts', 'managed-instance-unload.mts', 'managed-instance-listener.mts',
  'managed-instance-switch-input.mts', 'managed-instance-switch-runtime.mts', 'managed-instance-publish.mts', 'native-mcp-home.mts',
  'managed-launch-prepare.mts', 'managed-launch-source.mts', 'managed-launch-business.mts', 'managed-launch-environment.mts',
  'managed-launch-assembly.mts', 'managed-project-projection.mts',
  'evaluation-registry.patch.yml', 'evaluation-wait.mts', 'evaluation-judge-guard.mjs',
  'scenario-analysis-guard.mjs', 'evaluation-case-scheduler.mts', 'instance-execution.mts', 'instance-compose.mts', 'instance.compose.json',
  'instance-startup.json', 'tcp-port-probe.mts',
  'instance-workspace.mts', 'verification.compose.yaml', 'managed-compose.mts', 'managed-artifacts.mts', 'managed-plugins.mts',
  'managed-mcp-seed.mts', 'native-mcp-seed.mts', 'profile-compat.mts', 'source.lock.json', 'runtime-role.mts',
  'runtime-packages.mjs', 'image-identity.mts', 'standard-dependencies.mts', 'python-dependency-probe.mts', 'runtime-model.patch.yml',
  'verification-home-controls/web-profile.package.json', 'verification-home-controls/locked-bootstrap.env']

const projectSources = ['packages/host/hep-context/contracts/platform-entry.ts', 'packages/host/hep-context/contracts/strict-json.ts',
  'packages/host/hep-context/contracts/program-io.ts',
  'packages/host/hep-context/contracts/rpc-result.ts', 'packages/host/hep-context/contracts/mcp-group-reference.ts',
  'packages/host/hep-context/contracts/dsh-runtime.ts', 'packages/host/hep-context/contracts/source-lock.ts',
  'packages/host/hep-context/contracts/workspace.ts', 'packages/host/hep-context/contracts/paths.ts',
  'packages/host/hep-instances/package.json', 'packages/host/hep-persistence-postgres/package.json',
  'packages/host/hep-instances/src/model-projection.ts', 'packages/host/hep-instances/src/model-policy.ts',
  'packages/host/hep-instances/contracts/registration-identity.ts',
  'packages/host/hep-gateway/package.json', 'packages/host/hep-gateway/contracts/entry.ts',
  'packages/host/hep-instances/contracts/business-access.ts', 'packages/host/hep-instances/contracts/business-instance.ts',
  'packages/host/hep-instances/contracts/route-projection.ts', 'packages/host/hep-instances/contracts/route-projection-write.ts',
  'packages/host/hep-instances/contracts/postgres-registry.ts', 'apps/cli/package.json', 'apps/cli/instance-io.mts',
  'packages/host/hep-persistence-postgres/contracts/instance-registration.ts', 'packages/host/hep-persistence-postgres/contracts/instance-import-source.ts',
  'packages/host/hep-persistence-postgres/contracts/instance-database.ts', 'packages/host/hep-persistence-postgres/contracts/instance-cutover.ts',
  'packages/host/hep-persistence-postgres/contracts/instance-mutations.ts',
  'packages/host/hep-persistence-postgres/contracts/business-authority-scope.ts',
  'packages/host/hep-persistence-postgres/contracts/business-authority-store.ts',
  'packages/host/hep-persistence-postgres/contracts/business-control-migration.ts',
  'packages/host/hep-persistence-postgres/contracts/business-permission-audit.ts',
  'packages/host/hep-persistence-postgres/contracts/external-access-archive.ts',
  'packages/host/hep-persistence-postgres/contracts/external-audit.ts',
  'packages/host/hep-persistence-postgres/contracts/external-backfill.ts',
  'packages/host/hep-persistence-postgres/contracts/external-invocations.ts',
  'packages/host/hep-persistence-postgres/contracts/external-management-archive.ts',
  'packages/host/hep-persistence-postgres/contracts/external-management.ts',
  'packages/host/hep-persistence-postgres/contracts/native-schedule.ts',
  'packages/host/hep-business-control/contracts/runtime-address.ts',
  'packages/host/hep-evaluation/src/contract.ts', 'packages/host/hep-evaluation/src/selection.ts',
  'packages/host/hep-evaluation/contracts/evaluation-file.ts', 'packages/host/hep-evaluation/contracts/run-evidence-files.ts',
  'packages/host/hep-evaluation/src/frozen-input.ts', 'packages/host/hep-evaluation/lib/contract.js', 'packages/host/hep-evaluation/lib/frozen-input.js',
  'packages/host/hep-evaluation/src/scenario-analysis.ts', 'packages/host/hep-evaluation/src/scenario-analysis-facts.ts',
  'packages/host/hep-evaluation/src/scenario-analysis-evidence.ts', 'packages/host/hep-evaluation/src/scenario-analysis-validation.ts',
  'packages/host/hep-evaluation/lib/scenario-analysis.js',
  'packages/host/hep-evaluation/src/run-report.ts', 'packages/host/hep-evaluation/lib/run-report.js',
  'packages/host/hep-mcp/contracts/connections.ts', 'packages/host/hep-mcp/contracts/platform-links.ts',
  'packages/host/hep-engineering/package.json', 'packages/host/hep-engineering/src/asset-build.ts', 'packages/host/hep-engineering/lib/asset-build.js',
  'packages/host/hep-engineering/resources/historical-workflow-sources.json',
  'packages/host/hep-engineering/src/asset-compiler.ts', 'packages/host/hep-engineering/lib/asset-compiler.js',
  'packages/host/hep-engineering/src/asset-dependencies.ts', 'packages/host/hep-engineering/lib/asset-dependencies.js',
  'packages/host/hep-engineering/src/workflow-runtime.ts', 'packages/host/hep-engineering/src/workflow-model-roles.ts',
  'packages/host/hep-mcp/contracts/fixed-composition.ts',
  'packages/host/hep-assets/contracts/version-source.ts', 'packages/host/hep-assets/contracts/version-id.ts',
  'packages/host/hep-context/contracts/business-default.ts', 'packages/host/hep-evaluation/src/jobs.ts',
  'packages/host/hep-evaluation/src/model-usage.ts', 'packages/host/hep-evaluation/contracts/model-attempt.ts',
  'packages/host/hep-evaluation/contracts/mcp-fixture.ts', 'packages/host/hep-evaluation/contracts/model-attempts.ts', 'packages/host/hep-evaluation/contracts/workflow-model-route.ts',
  'packages/runtime/hep-business-runtime/adapter/managed-model-runtime.mts', 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-runtime.js',
  'packages/runtime/hep-business-runtime/adapter/model-binding-runtime.mts', 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-binding-runtime.js',
  'packages/host/hep-assets/contracts/local-capabilities.ts',
  'packages/host/hep-context/contracts/redaction.ts', 'packages/tooling/hep-deploy/platform-support/plugin/lib/evaluation-wait.mjs', 'packages/tooling/hep-deploy/platform-support/plugin/lib/dsh-eval-common.mjs',
  'packages/host/hep-persistence-postgres/contracts/evaluation-registration.ts',
  'packages/host/hep-persistence-postgres/contracts/evaluation-runs.ts', 'packages/host/hep-persistence-postgres/contracts/evaluation-artifacts.ts',
  'packages/host/hep-persistence-postgres/contracts/evaluation-format.ts', 'packages/host/hep-persistence-postgres/contracts/evaluation-sealing.ts',
  'packages/host/hep-persistence-postgres/contracts/evaluation-decisions.ts',
  'packages/host/hep-persistence-postgres/contracts/evaluation-migration.ts',
  'packages/host/hep-evaluation/package.json', 'packages/host/hep-evaluation/contracts/legacy-evaluation.ts',
  'packages/host/hep-evaluation/contracts/postgres-maintenance.ts', 'packages/host/hep-evaluation/src/comparison.ts',
  'packages/tooling/hep-deploy/package.json', 'packages/tooling/hep-deploy/image.mts', 'packages/tooling/hep-deploy/runtime-image.mts',
  'packages/tooling/hep-deploy/agent/artifact-groups.mts', 'packages/tooling/hep-deploy/business-build.mts',
  'packages/tooling/hep-deploy/manifest.mts', 'packages/tooling/hep-deploy/fsutil.mts', 'packages/tooling/hep-deploy/standard-dependencies.mts',
  'packages/tooling/hep-deploy/python-project.mts', 'packages/tooling/hep-deploy/deployment-environment.mts',
  'packages/host/hep-context/contracts/environment.ts', 'packages/host/hep-context/contracts/environment-schema.ts',
  'packages/host/hep-context/contracts/docker-process-environment.ts',
  'packages/host/hep-context/contracts/config-lock.ts',
  'packages/host/hep-context/contracts/migration-file.ts', 'packages/host/hep-context/contracts/directory-layout.ts',
  'packages/host/hep-context/contracts/temporary-gc.ts', 'packages/host/hep-context/resources/directory-layout.json',
  'packages/host/hep-context/contracts/profile-files.ts', 'packages/host/hep-context/contracts/model-credential.ts',
  'packages/host/hep-instances/contracts/gateway-registration.ts', 'packages/host/hep-business-control/contracts/configuration.ts',
  'packages/host/hep-business-control/contracts/local-provider-settings.ts', 'packages/host/hep-business-control/contracts/provider-factories.ts',
  'packages/host/hep-business-control/src/provider-registry.ts',
  'packages/host/hep-business-control/contracts/provider-http.ts', 'packages/host/hep-business-control/contracts/local-identity-settings.ts',
  'packages/host/hep-business-control/contracts/http-identity-wire.ts',
  'packages/host/hep-business-control/contracts/local-assessment-settings.ts',
  'packages/host/hep-business-control/contracts/http-assessment-wire.ts',
  'packages/host/hep-business-control/contracts/authorization-binding.ts',
  'packages/host/hep-business-control/contracts/provider-adapter.ts', 'packages/host/hep-business-control/contracts/runtime-error.ts',
  'packages/host/hep-business-control/contracts/runtime-control-state.ts', 'packages/host/hep-business-control/contracts/sdk-machine-fixture.ts',
  'packages/host/hep-business-control/contracts/authority-projection.ts', 'packages/host/hep-business-control/contracts/postgres-authority.ts',
  'packages/host/hep-business-control/package.json', 'packages/host/hep-business-control/contracts/legacy-business-control.ts',
  'packages/host/hep-business-control/contracts/postgres-maintenance.ts',
  'packages/host/hep-business-control/src/runtime-control.ts',
  'packages/host/hep-business-control/src/runtime-control-execution.ts', 'packages/host/hep-business-control/src/runtime-control-helpers.ts',
  'packages/host/hep-business-control/src/runtime-control-policy.ts', 'packages/host/hep-business-control/src/runtime-control-provider-checks.ts',
  'packages/host/hep-business-control/src/runtime-control-replica.ts',
  'packages/host/hep-business-control/src/runtime-providers.ts', 'packages/host/hep-business-control/src/runtime-reports.ts',
  'packages/host/hep-business-control/contracts/runtime-diagnostics.ts',
  'packages/host/hep-business-control/contracts/secret-file.ts',
  'packages/host/hep-business-control/contracts/local-policy-settings.ts',
  'packages/host/hep-business-control/contracts/http-policy-wire.ts',
  'packages/runtime/hep-business-control-client/contracts/binding.ts',
  'packages/runtime/hep-business-runtime/contracts/boot.ts',
  'packages/host/hep-assets/package.json', 'packages/host/hep-assets/contracts/evaluation-document.ts',
  'packages/host/hep-assets/contracts/candidate-files.ts', 'packages/host/hep-assets/contracts/candidate-path.ts',
  'packages/host/hep-assets/contracts/dependency-declarations.ts', 'packages/host/hep-assets/src/source.ts', 'packages/host/hep-assets/lib/source.js',
  'packages/host/hep-assets/contracts/business-identity.ts', 'packages/host/hep-assets/contracts/harness-runtime.ts',
  'packages/host/hep-assets/contracts/harness-runtime-config.ts',
  'packages/host/hep-assets/contracts/harness-preset-projection.ts',
  'packages/host/hep-assets/contracts/asset-rpc.ts', 'packages/host/hep-assets/contracts/asset-error.ts', 'packages/host/hep-assets/contracts/asset-files.ts',
  'packages/host/hep-evaluation/lib/runs.js', 'packages/host/hep-evaluation/lib/comparison.js']

export function evaluationImplementationFiles(programRoot: string, serviceRoot = programRoot): Array<[string, string]> {
  const adapter = join(programRoot, 'packages/runtime/hep-business-runtime/adapter')
  const support = existsSync(adapter) ? readdirSync(adapter).filter(name => /^(?:dsh-eval-|evaluation-execution-|run-record-|scenario-analysis-)[a-z0-9-]+\.mts$/.test(name)) : []
  const presetRoot = join(adapter, 'evaluation-presets')
  const presets = existsSync(presetRoot) ? readdirSync(presetRoot, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => relative(adapter, join(entry.parentPath, entry.name))).sort() : []
  const result: Array<[string, string]> = [...[...new Set([...adapterSources, ...support, ...presets])].map(name => [name, join(adapter, name)] as [string, string]),
    ...projectSources.map(name => [name, join(programRoot, name)] as [string, string])]
  const prefix = serviceRoot === programRoot ? '' : 'service/'
  const evaluation = evaluationIoEntry(serviceRoot)
  const instance = programIoEntry(serviceRoot, 'instance-io')
  if (evaluation) result.push([prefix + evaluation.name, evaluation.file])
  if (instance && (prefix || !instance.descriptor)) result.push([prefix + instance.name, instance.file])
  const descriptor = evaluation?.descriptor ?? instance?.descriptor
  if (prefix && descriptor) result.push([prefix + relative(serviceRoot, descriptor), descriptor])
  return result
}
