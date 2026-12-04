import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import test from 'node:test'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const source = (await build({ entryPoints: [new URL('../src/instances/runtime-images-client.tsx', import.meta.url).pathname],
  bundle: true, write: false, platform: 'node', format: 'cjs', external: ['react', 'react/jsx-runtime'] })).outputFiles[0].text
const imageA = { id: `sha256:${'a'.repeat(64)}`, tag: 'hep_standard_image:one', arch: 'amd64', registrable: true }
const imageB = { id: `sha256:${'b'.repeat(64)}`, tag: 'hep_standard_image:two', arch: 'arm64', registrable: true }
const compatibility = { checkedAt: '2026-11-16T01:00:00Z' }

function component({ respond, onImported, active = true, images = [imageA, imageB] } = {}) {
  const states = [], dependencies = [], cleanups = [], calls = []
  let cursor = 0, effects = [], changed = false, tree
  const react = { ...require('react'),
    useState(initial) { const at = cursor++; if (!(at in states)) states[at] = initial; return [states[at], value => {
      const next = typeof value === 'function' ? value(states[at]) : value
      if (!Object.is(next, states[at])) { states[at] = next; changed = true }
    }] },
    useRef(initial) { const at = cursor++; if (!(at in states)) states[at] = { current: initial }; return states[at] },
    useEffect(effect, deps) { const at = cursor++; if (!dependencies[at] || deps.some((value, index) => !Object.is(value, dependencies[at][index]))) {
      dependencies[at] = deps; effects.push(() => { cleanups[at]?.(); cleanups[at] = effect() })
    } },
  }
  const module = { exports: {} }
  vm.runInNewContext(source, { module, exports: module.exports, require: name => name === 'react' ? react : require(name) })
  let imported = 0
  const props = { active, images, async call(action, input) { calls.push({ action, input }); return respond?.(action, input) },
    async onImagesChanged() { imported++; await onImported?.() } }
  function render() {
    let count = 0
    do { if (++count > 20) throw new Error('render loop'); cursor = 0; effects = []; changed = false
      tree = module.exports.RuntimeImageMaintenance(props); effects.forEach(effect => effect())
    } while (changed)
  }
  async function settle() { for (let at = 0; at < 4; at++) { await new Promise(resolve => setImmediate(resolve)); render() } }
  function nodes(value) {
    if (!arguments.length) value = tree
    if (Array.isArray(value)) return value.flatMap(nodes)
    if (!value || typeof value !== 'object') return []
    if (typeof value.type === 'function') return nodes(value.type(value.props))
    return [value, ...nodes(value.props?.children)]
  }
  function text(value) {
    if (!arguments.length) value = tree
    if (Array.isArray(value)) return value.map(text).join('')
    return value && typeof value === 'object' ? typeof value.type === 'function' ? text(value.type(value.props)) : text(value.props?.children) : String(value ?? '')
  }
  const button = name => nodes().find(node => node.type === 'button' && text(node) === name)
  const field = name => nodes().find(node => node.props?.['aria-label'] === name)
  function fill(name, value) { field(name).props.onChange({ target: { value } }); render() }
  render()
  return { calls, nodes, text, render, settle, button, field, fill, get imported() { return imported },
    setActive(value) { props.active = value; render() }, setImages(value) { props.images = value; render() },
    unmount() { cleanups.forEach(cleanup => cleanup?.()) } }
}

test('服务器镜像选择器仅显示 Runtime 候选，空状态保留归档入口', () => {
  const pending = { ...imageA, fingerprint: imageA.id, standard: false }
  const verified = { ...imageB, arch: 'amd64', standard: true, compatibility }
  const postgres = { id: `sha256:${'c'.repeat(64)}`, tag: 'postgres:fixture', registrable: false }
  const wrongArch = { id: `sha256:${'d'.repeat(64)}`, tag: 'runtime:arm', arch: 'arm64', fingerprint: imageA.id, registrable: false }
  const ui = component({ images: [postgres, verified, wrongArch, pending] })
  const select = () => ui.field('服务器镜像')
  const options = () => ui.nodes(select()).filter(node => node.type === 'option').map(node => node.props.value)
  assert.deepEqual(options(), ['', pending.id, verified.id])
  ui.fill('服务器镜像', pending.id)
  ui.setImages([postgres, wrongArch, { ...pending, registrable: false }])
  assert.deepEqual(options(), [''])
  assert.equal(select().props.value, '')
  assert.equal(select().props.disabled, true)
  assert.match(ui.text(), /服务器上没有可用的 Runtime 镜像候选/)
  assert.ok(ui.button('导入镜像归档'))
})

test('服务器镜像登记按完整 ID 提交，按需获取证据并在成功后刷新', async () => {
  const candidate = { ...imageA, fingerprint: imageA.id, standard: false }
  const standard = { ...imageB, standard: true, compatibility }
  const proofLabel = '服务器构建证据绝对路径'
  const ui = component({ images: [candidate, standard], respond: (_action, input) => ({
    image: { ...candidate, compatibility, standard: Boolean(input.evidence), warnings: input.evidence ? [] : ['镜像构建指纹不符'] },
  }) })
  assert.equal(ui.field(proofLabel), undefined)
  ui.fill('服务器镜像', standard.id)
  assert.match(ui.text(), /已通过 Runtime 基础校验/)
  assert.ok(ui.button('校验并登记'))
  ui.fill('服务器镜像', candidate.id)
  ui.button('校验并登记').props.onClick(); await ui.settle()
  assert.equal(ui.imported, 1)
  assert.match(ui.text(), /镜像构建指纹不符/)
  ui.fill(proofLabel, 'build.json')
  assert.equal(ui.button('校验并登记').props.disabled, true)
  ui.fill(proofLabel, '/srv/runtime/build.json')
  ui.button('校验并登记').props.onClick(); await ui.settle()
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls)), [
    { action: 'runtime-images/register', input: { image: candidate.id } },
    { action: 'runtime-images/register', input: { image: candidate.id, evidence: '/srv/runtime/build.json' } },
  ])
  assert.equal(ui.imported, 2)
  assert.match(ui.text(), /已通过 Runtime 基础校验，可设为默认/)
  ui.setImages([standard])
  assert.equal(ui.field('服务器镜像').props.value, '')
  assert.match(ui.text(), /所选镜像已不在服务器列表中/)
  assert.equal(ui.button('校验并登记'), undefined)
  ui.setImages([candidate, standard])
  assert.equal(ui.field('服务器镜像').props.value, '')
})

test('导入明确读取服务器文件，拒绝相对路径且不显示浏览器上传控件', async () => {
  const ui = component()
  assert.match(ui.text(), /位于运行平台的服务器.*不上传浏览器本地文件/)
  assert.equal(ui.nodes().some(node => node.type === 'input' && node.props.type === 'file'), false)
  ui.fill('服务器镜像归档绝对路径', 'Downloads/runtime.tar')
  ui.button('导入镜像归档').props.onClick(); await ui.settle()
  assert.match(ui.text(), /服务器上的归档绝对路径/)
  assert.equal(ui.calls.length, 0)
  ui.fill('服务器镜像归档绝对路径', '/srv/runtime.tar')
  ui.fill('服务器构建证据绝对路径（可选）', 'build.json')
  ui.button('导入镜像归档').props.onClick(); await ui.settle()
  assert.equal(ui.calls.length, 0)
})

test('导入传递服务器归档与可选来源证据，显示实际身份并刷新父列表', async () => {
  const ui = component({ respond: () => ({ imported: imageB, warnings: ['历史标准版本已按来源证据核对'] }) })
  ui.fill('服务器镜像归档绝对路径', ' /srv/images/runtime.tar ')
  ui.fill('服务器构建证据绝对路径（可选）', ' /srv/images/build.json ')
  ui.button('导入镜像归档').props.onClick(); await ui.settle()
  assert.equal(ui.calls.length, 1)
  assert.equal(ui.calls[0].action, 'runtime-images/import')
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls[0].input)), { archive: '/srv/images/runtime.tar', evidence: '/srv/images/build.json' })
  assert.equal(ui.imported, 1)
  assert.match(ui.text(), new RegExp(imageB.id))
  assert.match(ui.text(), /架构 arm64/)
  assert.match(ui.text(), /历史标准版本已按来源证据核对/)
})

test('导入进行中禁止重复派发和其他操作，导入成功但刷新失败仍保留实际结果', async () => {
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const ui = component({ respond: () => pending, onImported: () => { throw new Error('列表暂时不可读') } })
  ui.fill('服务器镜像归档绝对路径', '/srv/runtime.tar')
  const submit = ui.button('导入镜像归档').props.onClick
  submit(); submit(); ui.render()
  assert.equal(ui.calls.length, 1)
  assert.match(ui.text(), /正在导入服务器镜像/)
  for (const name of ['导入镜像归档', '查询使用情况', '预览可清理镜像']) assert.equal(ui.button(name).props.disabled, true)
  assert.equal(ui.field('服务器镜像归档绝对路径').props.disabled, true)
  finish({ imported: imageA }); await ui.settle()
  assert.equal(ui.imported, 1)
  assert.match(ui.text(), new RegExp(imageA.id))
  assert.match(ui.text(), /镜像已导入，列表刷新失败.*列表暂时不可读/)
})

test('使用情况按实际 Image ID 查询，展示实例、空结果和 warning', async () => {
  const ui = component({ respond: (_action, input) => ({ image_id: input.image_id,
    instances: input.image_id === imageB.id ? [{ name: 'temporary-instance', image_tag: imageB.tag }] : [],
    warnings: ['只统计当前实例登记'] }) })
  ui.fill('服务器镜像', imageB.id)
  ui.button('查询使用情况').props.onClick(); await ui.settle()
  assert.equal(ui.calls[0].action, 'runtime-images/usage')
  assert.equal(ui.calls[0].input.image_id, imageB.id)
  assert.match(ui.text(), /temporary-instance/)
  assert.match(ui.text(), /只统计当前实例登记/)
  ui.fill('服务器镜像', imageA.id)
  ui.button('查询使用情况').props.onClick(); await ui.settle()
  assert.match(ui.text(), /没有实例登记使用该镜像/)
  assert.doesNotMatch(ui.text(), /temporary-instance/)
})

test('引用不完整时保留候选与原因并禁用实际清理', async () => {
  const ui = component({ respond: () => ({ dry_run: true, candidates: [imageB], protected_image_ids: [imageA.id],
    warnings: ['实例镜像引用无法读取：fixture/instance.json'], message: '引用登记读取不完整，本次仅展示候选，未删除镜像' }) })
  ui.button('预览可清理镜像').props.onClick(); await ui.settle()
  assert.equal(ui.calls[0].action, 'runtime-images/prune')
  assert.equal(ui.calls[0].input.dry_run, true)
  assert.match(ui.text(), /可清理候选：1 项/)
  assert.match(ui.text(), /受保护镜像：1 项/)
  assert.match(ui.text(), new RegExp(imageA.id))
  assert.match(ui.text(), new RegExp(imageB.id))
  assert.match(ui.text(), /引用登记读取不完整/)
  assert.equal(ui.button('清理上述候选').props.disabled, true)
})

test('失败清晰可见，非活动组件和离开后的旧响应不继续发起操作', async () => {
  const ui = component({ respond: () => { throw new Error('Docker 服务不可用') } })
  ui.button('预览可清理镜像').props.onClick(); await ui.settle()
  assert.match(ui.text(), /Docker 服务不可用/)
  assert.ok(ui.nodes().some(node => node.props?.role === 'alert'))
  ui.setActive(false)
  for (const name of ['导入镜像归档', '查询使用情况', '预览可清理镜像']) assert.equal(ui.button(name).props.disabled, true)
  ui.button('预览可清理镜像').props.onClick(); await ui.settle()
  assert.equal(ui.calls.length, 1)
  let finish
  const pending = component({ respond: () => new Promise(resolve => { finish = resolve }) })
  pending.fill('服务器镜像归档绝对路径', '/srv/runtime.tar')
  pending.button('导入镜像归档').props.onClick(); pending.unmount()
  finish({ imported: imageA }); await pending.settle()
  assert.equal(pending.imported, 0)
})


test('执行清理只传已经展示的immutable候选，保留结果并刷新列表', async () => {
  const ui = component({ respond: (_action, input) => input.dry_run
    ? { dry_run: true, candidates: [imageB], protected_image_ids: [imageA.id] }
    : { dry_run: false, candidates: [imageB], protected_image_ids: [imageA.id], deleted: [imageB.id], failed: [], skipped_image_ids: [] } })
  ui.button('预览可清理镜像').props.onClick(); await ui.settle()
  ui.button('清理上述候选').props.onClick(); await ui.settle()
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls[1])), { action: 'runtime-images/prune', input: { dry_run: false, image_ids: [imageB.id] } })
  assert.match(ui.text(), /已清理：1 项/)
  assert.equal(ui.imported, 1)
  assert.equal(ui.button('清理上述候选'), undefined)
})

test('详情和校验读取实际ID，展示真实元数据、来源和校验结果', async () => {
  const ui = component({ respond: () => ({ image: { ...imageA, size: 123456, created: '2026-11-16T01:00:00Z', standard: true,
    source: { kind: 'build-evidence', commit: 'abc', scope: 'technical-fixture' }, warnings: ['验证提示'] } }) })
  ui.fill('服务器镜像', imageA.id)
  for (const name of ['读取镜像详情', '核对构建来源']) { ui.button(name).props.onClick(); await ui.settle() }
  assert.deepEqual(ui.calls.map(call => call.action), ['runtime-images/inspect', 'runtime-images/validate'])
  assert.ok(ui.calls.every(call => call.input.image === imageA.id))
  assert.match(ui.text(), /123,456 字节/); assert.match(ui.text(), /构建来源已核验/)
  assert.match(ui.text(), /technical-fixture/); assert.match(ui.text(), /验证提示/)
})
