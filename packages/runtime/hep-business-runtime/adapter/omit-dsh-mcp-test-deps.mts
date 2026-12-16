import { readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(process.argv[2])
const client = join(root, 'packages/mcp/mcp-client')
// 官方 CUA MCP 扩展依赖 server。客户端测试额外使用 Node 适配器和示例服务端。
const names = ['node', 'server-everything', 'server-filesystem']
const scope = '@modelcontextprotocol'
const runtimeFields = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const
type RuntimeDependencies = Partial<Record<(typeof runtimeFields)[number], Record<string, unknown>>>
const readManifest = (path: string): RuntimeDependencies => JSON.parse(readFileSync(path, 'utf8'))

// 核对整个原生工作区，避免 DSH 升级后误删新增的运行时依赖。
function verifyWorkspace(directory: string) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
      verifyWorkspace(path)
    }
    if (entry.isFile() && entry.name === 'package.json') {
      const manifest = readManifest(path)
      for (const field of runtimeFields) {
        for (const name of names) {
          const id = scope + '/' + name
          if (Object.hasOwn(manifest[field] ?? {}, id)) {
            throw new Error(`${path} 声明了运行时依赖 ${field}.${id}`)
          }
        }
      }
    }
  }
}

readManifest(join(client, 'package.json'))
verifyWorkspace(root)
const modules = join(root, 'node_modules')
const store = join(modules, '.pnpm')

for (const entry of readdirSync(store, { withFileTypes: true })) {
  if (names.some(name => entry.name.startsWith(`${scope}+${name}@`))) {
    rmSync(join(store, entry.name), { recursive: true, force: true })
  }
}
for (const directory of [modules, join(store, 'node_modules'), join(client, 'node_modules')]) {
  for (const name of names) {
    rmSync(join(directory, scope, name), { force: true })
  }
}
for (const binary of ['mcp-server-everything', 'mcp-server-filesystem']) {
  rmSync(join(client, 'node_modules/.bin', binary), { force: true })
}
