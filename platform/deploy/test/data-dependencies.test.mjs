import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { copyDataDependencies } from '../data.mts'

test('业务插件依赖缺项只提醒，装入现有资源并保留原资源权限', t => {
  const warnings = []
  t.mock.method(console, 'warn', message => warnings.push(message))
  const root = mkdtempSync(join(tmpdir(), 'hep-data-deps-'))
  try {
    const data = join(root, 'data'), assets = join(root, 'assets')
    const relative = 'evolution/experiments/EXP-example-001/candidate/dsh/managed/voice'
    mkdirSync(join(data, 'config'), { recursive: true })
    const exp = join(data, 'evolution/experiments/EXP-example-001')
    mkdirSync(join(exp, 'candidate'), { recursive: true })
    writeFileSync(join(exp, 'change.yaml'), 'experiment_id: EXP-example-001\nagent_id: example\n')
    writeFileSync(join(exp, 'candidate/harness.yaml'), 'loadable_assets:\n  workspace: dsh/workspace\n  preset_root: dsh/presets\n  managed_root: dsh/managed\n  preset_id: example\n  profile_patch: dsh/managed/example.patch.yml\n')
    mkdirSync(join(data, relative), { recursive: true })
    writeFileSync(join(data, relative, 'package.json'), JSON.stringify({ dependencies: { '@example/runtime': '1.0.0' },
      peerDependencies: { react: '18', optional: '1' }, peerDependenciesMeta: { optional: { optional: true } } }))
    assert.doesNotThrow(() => copyDataDependencies(data, assets))
    assert.ok(warnings.some(message => message.includes('@example/runtime')))
    mkdirSync(join(assets, 'data', relative, 'node_modules/@example/runtime'), { recursive: true })
    const dependency = join(assets, 'data', relative, 'node_modules/@example/runtime')
    writeFileSync(join(dependency, 'index.js'), 'export default true', { mode: 0o600 })
    chmodSync(dependency, 0o700)
    assert.doesNotThrow(() => copyDataDependencies(data, assets))
    assert.ok(warnings.some(message => message.includes('react')))
    mkdirSync(join(assets, 'data', relative, 'node_modules/react'))
    writeFileSync(join(assets, 'data', relative, 'cache'), '不装入')
    // 旧快照含实体目录，新资源改为包管理器链接，必须替换而不是合并。
    mkdirSync(join(data, relative, 'node_modules/@example/runtime'), { recursive: true })
    writeFileSync(join(data, relative, 'node_modules/old-native-module'), '旧架构')
    mkdirSync(join(assets, 'data', relative, 'node_modules/@example/linked'))
    symlinkSync('linked', join(assets, 'data', relative, 'node_modules/@example/link'))
    mkdirSync(join(data, relative, 'node_modules/@example/link'))
    copyDataDependencies(data, assets)
    assert.ok(existsSync(join(data, relative, 'node_modules/@example/runtime')))
    assert.equal(statSync(join(data, relative, 'node_modules/@example/runtime')).mode & 0o777, 0o755)
    assert.equal(statSync(join(data, relative, 'node_modules/@example/runtime/index.js')).mode & 0o777, 0o644)
    assert.equal(statSync(dependency).mode & 0o777, 0o700)
    assert.equal(existsSync(join(data, relative, 'cache')), false)
    assert.equal(existsSync(join(data, relative, 'node_modules/old-native-module')), false)
    assert.equal(lstatSync(join(data, relative, 'node_modules/@example/link')).isSymbolicLink(), true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
