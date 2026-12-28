import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultAssetRoot } from '../../packages/host/hep-context/contracts/paths.ts'

/** 目录实现是数据仓的公开工具。独立程序仓单测以固定回执代替可选的配套数据仓。 */
export function installCatalogFixture(data: string, ids: string[] = []) {
  const mcp = join(data, 'mcp')
  const validator = 'validate-catalog.mts'
  mkdirSync(join(mcp, 'compositions'), { recursive: true })
  const records = ids.map(id => {
    const dir = join(mcp, 'compositions', id)
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src/index.ts'), 'export {}\n')
    writeFileSync(join(dir, 'composition.json'), JSON.stringify({ id, draft: {} }))
    return { id, path: `compositions/${id}/composition.json` }
  })
  writeFileSync(join(mcp, 'compositions.json'), JSON.stringify({ compositions: records }))
  const tool = join(defaultAssetRoot(), 'mcp', validator)
  if (existsSync(tool)) copyFileSync(tool, join(mcp, validator))
  else {
    // 此回执提供方仅用于无数据仓的 CLI 协议和 PostgreSQL 域测试；真实目录校验由数据仓独立测试。
    const items = ids.map(id => ({ id, status: 'draft' }))
    const receipt = { compositions: items, registered_count: items.length, published_count: 0, draft_count: items.length,
      unregistered_count: 0, valid: true, errors: [] }
    writeFileSync(join(mcp, validator), `import { readFileSync } from 'node:fs'\nconsole.log(readFileSync(new URL('./catalog-fixture.json', import.meta.url), 'utf8'))\n`)
    writeFileSync(join(mcp, 'catalog-fixture.json'), JSON.stringify(receipt))
  }
}

export function addUnregisteredCatalogFixture(data: string, id: string) {
  const mcp = join(data, 'mcp')
  mkdirSync(join(mcp, 'compositions', id))
  const fixture = join(mcp, 'catalog-fixture.json')
  if (existsSync(fixture)) writeFileSync(fixture, JSON.stringify({ compositions: [{ id, status: 'unregistered' }],
    registered_count: 0, published_count: 0, draft_count: 0, unregistered_count: 1, valid: true, errors: [] }))
}
