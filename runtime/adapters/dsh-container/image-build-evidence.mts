import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const [path, source_id, source_repository, source_commit, source_tree, pnpm_lock_sha256, package_manager,
  node_base, local_image_tag, local_image_id, platform, dsh_cli_version, dsh_command_version, pnpm_runtime_version,
  build_network_mode, apt_mirror_main, npm_registry, image_build_fingerprint, image_label_key, inputDigests,
  chinese_font_family, declaredCommit, declaredTree, declaredLock, image_label_fingerprint,
  declaredPlatform, declaredDsh, declaredPnpm, help, chromium, runtime_role] = process.argv.slice(2)

const evidence = {
  schema_version: '1.1',
  recorded_at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  build_status: 'pass',
  source_id, source_repository, source_commit, source_tree, pnpm_lock_sha256,
  declared_source: { commit: declaredCommit, tree: declaredTree, pnpm_lock_sha256: declaredLock },
  package_manager, node_base, local_image_tag, local_image_id, platform, dsh_cli_version, dsh_command_version,
  pnpm_runtime_version, build_network_mode, apt_mirror_main,
  apt_mirror_security: apt_mirror_main === 'http://mirrors.aliyun.com/debian' ? 'http://mirrors.aliyun.com/debian-security' : 'http://deb.debian.org/debian-security',
  npm_registry, image_build_fingerprint, image_label_key, image_label_fingerprint, image_input_digests: JSON.parse(inputDigests!),
  runtime_role, chromium_executable: runtime_role === 'standalone' ? '/usr/bin/chromium' : null, chinese_font_family,
  apt_signed_metadata_preflight: 'pass', registry_digest_verified: false,
  scope: 'local image build and post-build diagnostics; no Harness or business acceptance',
}
const expected = {
  source_commit: declaredCommit, source_tree: declaredTree, pnpm_lock_sha256: declaredLock,
  platform: declaredPlatform, dsh_cli_version: declaredDsh, dsh_command_version: declaredDsh,
  pnpm_runtime_version: declaredPnpm, image_label_fingerprint: image_build_fingerprint,
}
const warnings = (Object.keys(expected) as (keyof typeof expected)[])
  .flatMap(key => evidence[key] === expected[key] ? [] : [key + '：登记 ' + expected[key] + '，实际 ' + evidence[key]])
if (!/^sha256:[0-9a-f]{64}$/.test(local_image_id ?? '')) warnings.push('Image ID 探测结果：' + local_image_id)
if (!help?.includes('Usage: dsh --profile web')) warnings.push('DSH Web 帮助探测结果：' + help)
if (runtime_role === 'standalone' && chromium !== 'available') warnings.push('Chromium 探测结果：' + chromium)
if (!/Noto.*CJK/.test(chinese_font_family ?? '')) warnings.push('中文字体探测结果：' + chinese_font_family)
for (const warning of warnings) console.error('hep: 提醒：' + warning)
const target = resolve(path!)
mkdirSync(dirname(target), { recursive: true })
writeFileSync(target, JSON.stringify({ ...evidence, diagnostic_status: warnings.length ? 'warning' : 'pass', warnings }, null, 2) + '\n', { flag: 'wx' })
