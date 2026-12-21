import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { dirname, join, resolve } from 'node:path'
import { assetContractPath } from '@harness-engineering-platform/hep-assets/business-asset-contract'
import { defaultAssetRoot } from '@harness-engineering-platform/hep-context/paths'
import { businessAgentsRoot } from '@harness-engineering-platform/hep-context/workspace'
import { temporaryDirectory } from '../../../../../tests/support/testkit.mts'

export const baseBranch = 'feat/platform-acceptance'
export const branch = 'dev/workstation'
export const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
export const json = (path, value) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value) + '\n')
}

export function publish(source, message) {
  git(source, 'add', '.')
  git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message)
  git(source, 'update-server-info')
  return git(source, 'rev-parse', 'HEAD')
}

export async function businessGitFixture(t, authorize = () => true) {
  const directory = temporaryDirectory(t, 'bootstrap-business-')
  const source = join(directory, 'origin'), workstation = join(directory, 'workstation')
  mkdirSync(source)
  git(source, 'init', '--initial-branch=' + baseBranch)
  const provider = businessAgentsRoot(defaultAssetRoot())
  const contract = join(source, assetContractPath)
  mkdirSync(dirname(contract), { recursive: true })
  copyFileSync(join(provider, assetContractPath), contract)
  json(join(source, 'manifest.yaml'), { schema_version: 1, agents: [] })
  validRelease(source)
  const commit = publish(source, 'initial')
  execFileSync('openssl', ['req', '-config', '/dev/null', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-nodes', '-subj', '/CN=fixture', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1',
    '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: directory, stdio: 'ignore' })
  const sources = new Map([['/repository.git', join(source, '.git')]])
  const cert = join(directory, 'cert.pem')
  const server = createServer({ key: readFileSync(join(directory, 'key.pem')), cert: readFileSync(cert) }, (req, res) => {
    if (!authorize(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' }).end(); return }
    const url = new URL(req.url, 'https://fixture')
    const prefix = url.pathname.slice(0, url.pathname.indexOf('/', 1))
    const gitFiles = sources.get(prefix)
    if (!gitFiles) { res.writeHead(404).end(); return }
    const file = resolve(gitFiles, '.' + url.pathname.slice(prefix.length))
    if (!url.pathname.startsWith(prefix + '/') || !file.startsWith(gitFiles + '/')
      || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) res.writeHead(404).end()
    else res.writeHead(200).end(readFileSync(file))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => { server.close(done); server.closeAllConnections() }))
  const previous = process.env.GIT_SSL_CAINFO
  process.env.GIT_SSL_CAINFO = cert
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_SSL_CAINFO
    else process.env.GIT_SSL_CAINFO = previous
  })
  const manager = join(workstation, 'manager-workspace'), root = join(manager, 'harness-engineering-platform-data')
  const url = `https://127.0.0.1:${server.address().port}/`
  return { workstation, source, commit, root, business: join(manager, 'business-agents'),
    request: { action: 'new', root, businessRepository: { url: url + 'repository.git', baseBranch, personalBranch: branch } },
    addBusinessPlugins(options) { return createBusinessPluginFixture(directory, sources, url, options) } }
}

function createBusinessPluginFixture(directory, sources, url, { scope = '@hep-business' } = {}) {
  const source = join(directory, 'plugin-origin'), packagePath = 'packages/bundle/example'
  mkdirSync(source)
  git(source, 'init', '--initial-branch=' + baseBranch)
  json(join(source, 'pnpm-workspace.yaml'), { packages: ['packages/*/*'] })
  json(join(source, 'pnpm-lock.yaml'), { lockfileVersion: '9.0', importers: { [packagePath]: {} } })
  json(join(source, packagePath, 'package.json'), { name: scope + '/example', version: '1.0.0', exports: './index.mjs' })
  writeFileSync(join(source, packagePath, 'index.mjs'), 'export const fixture = true\n')
  const commit = publish(source, 'initial plugins')
  sources.set('/plugins.git', join(source, '.git'))
  return { source, commit, packagePath, request: { url: url + 'plugins.git', baseBranch } }
}

export function validRelease(source) {
  json(join(source, 'release-manifest.yaml'), {
    kind: 'BusinessAgentReleaseManifest', schema_version: 1, source_contract: 'business:<agent-id>@<commit>', active_agent_ids: [],
  })
}
