import { join, relative, sep } from 'node:path'
import { readProgramPackageManifest } from '../../host/hep-context/contracts/plugin-catalog.ts'

export function platformClientBuildOptions(programRoot, client, plugins, remoteAccessDefinition = 'undefined') {
  const { peerDependencies } = readProgramPackageManifest(join(programRoot, client.directory))
  const peers = plugins.filter(plugin => Object.hasOwn(peerDependencies ?? {}, plugin.package))
  const contracts = peers.flatMap(plugin => plugin.sourceContracts
    .map(entry => [plugin.package + entry.key.slice(1), join(programRoot, entry.source)]))
  const browserContracts = new Set(['./contract', './decision-contract', './review-state'])
  const evaluation = peers.find(plugin => plugin.id === 'H06')
  const evaluationEntries = (evaluation?.entries ?? []).filter(entry => browserContracts.has(entry.key))
    .map(entry => [evaluation.package + entry.key.slice(1), join(programRoot, entry.source)])
  const alias = Object.fromEntries([...evaluationEntries, ...contracts])
  const legacyPlugin = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin')
  return {
    entryPoints: [join(programRoot, client.source)],
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    format: 'cjs',
    minifyWhitespace: true,
    minifySyntax: true,
    loader: { '.svg': 'dataurl', '.woff2': 'dataurl' },
    external: ['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
    legalComments: 'inline',
    define: { __HEP_CLIENT_REMOTE_ACCESS_URL__: remoteAccessDefinition },
    alias,
    plugins: [{
      name: 'hep-platform-client-boundary',
      setup(builder) {
        builder.onResolve({ filter: /^@harness-engineering-platform\/harness-platform(?:\/|$)/ }, ({ path }) => ({
          errors: [{ text: `平台客户端禁止依赖聚合包：${path}` }],
        }))
        builder.onResolve({ filter: /^@harness-engineering-platform\/hep-mcp\/manager-client$/ }, ({ path }) =>
          alias[path] ? { path: alias[path] } : { errors: [{ text: `缺少已声明的浏览器合同：${path}` }] })
        builder.onLoad({ filter: /.*/, namespace: 'file' }, ({ path }) => {
          const source = relative(legacyPlugin, path)
          if (source.startsWith('src' + sep) || source.startsWith('lib' + sep)) {
            return { errors: [{ text: `平台客户端禁止读取聚合目录中的源码或制品：${relative(programRoot, path)}` }] }
          }
        })
      },
    }],
    banner: {
      js: `window.__ModuleLoader__.load({id:${JSON.stringify(client.package)},factory:(require)=>{const module={exports:{}};const exports=module.exports;`,
    },
    footer: { js: 'return module.exports;}});' },
  }
}
