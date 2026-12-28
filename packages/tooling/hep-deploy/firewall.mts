import { spawnSync } from 'node:child_process'
import { isIP } from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { atomicWrite } from '../../host/hep-assets/contracts/asset-files.ts'

export type FirewallRule = { backend: 'firewalld'; zone: string; permanent: boolean; port: number; added: boolean }
  | { backend: 'ufw'; address: string; port: number; added: boolean }
const command = (program: string, args: string[]) => spawnSync(program, args, { encoding: 'utf8', timeout: 10_000, env: { ...process.env, LC_ALL: 'C' } })
export const deploymentFirewallPath = (dataRoot: string) => workspaceLocalPath(dataRoot, 'deployment-firewall.json')
export const firewallRuleIdentity = (entry: FirewallRule) => entry.backend === 'ufw' ? ['ufw', entry.port, entry.address].join(':')
  : ['firewalld', entry.port, entry.zone, entry.permanent].join(':')
function checked(program: string, args: string[]) {
  const result = command(program, args)
  if (result.status !== 0) throw new Error(`防火墙配置失败：${program} ${args.join(' ')}${result.error ? '：' + result.error.message : ''}`)
  return result.stdout.trim()
}

function assertRule(rule: FirewallRule) {
  if (!Number.isSafeInteger(rule.port) || rule.port < 1 || rule.port > 65_535 || typeof rule.added !== 'boolean'
    || !(rule.backend === 'firewalld' && /^[a-zA-Z0-9_-]+$/.test(rule.zone) && typeof rule.permanent === 'boolean'
      || rule.backend === 'ufw' && (rule.address === 'any' || isIP(rule.address) === 4))) throw new Error('防火墙台账规则格式无效')
}

export function deploymentFirewall(dataRoot: string): FirewallRule[] {
  const path = deploymentFirewallPath(dataRoot)
  if (!existsSync(path)) return []
  const value = JSON.parse(readFileSync(path, 'utf8'))
  if (value.schemaVersion !== 1 || !Array.isArray(value.rules)) throw new Error('防火墙台账格式无效')
  for (const rule of value.rules) assertRule(rule)
  return value.rules
}

const firewalldArgs = (rule: Extract<FirewallRule, { backend: 'firewalld' }>) => [`--zone=${rule.zone}`, ...(rule.permanent ? ['--permanent'] : [])]
const ufwArgs = (rule: Extract<FirewallRule, { backend: 'ufw' }>) => ['allow', 'to', rule.address, 'port', String(rule.port), 'proto', 'tcp']
function ufwContains(rule: Extract<FirewallRule, { backend: 'ufw' }>) {
  const lines = checked('ufw', ['show', 'added']).split('\n').map(line => line.trim())
  return lines.includes(`ufw ${ufwArgs(rule).join(' ')}`)
}

function reconcileFirewalld(rule: Extract<FirewallRule, { backend: 'firewalld' }>, restore: boolean) {
  const args = firewalldArgs(rule), ruleName = `${rule.port}/tcp`
  const status = command('firewall-cmd', [...args, `--query-port=${ruleName}`]).status
  if (status !== 0 && status !== 1) throw new Error(`无法核对 firewalld ${rule.zone} 的 ${ruleName} 规则`)
  if (restore === (status === 0)) return false
  checked('firewall-cmd', [...args, `--${restore ? 'add' : 'remove'}-port=${ruleName}`])
  return true
}

function reconcileUfw(rule: Extract<FirewallRule, { backend: 'ufw' }>, restore: boolean) {
  if (restore === ufwContains(rule)) return false
  const result = checked('ufw', restore ? ufwArgs(rule) : ['--force', 'delete', ...ufwArgs(rule)])
  return !/Skipping adding existing rule/i.test(result)
}

export function reconcileDeploymentFirewall(rules: FirewallRule[], restore: boolean) {
  for (const rule of rules) {
    assertRule(rule)
    if (!rule.added) continue
    if (rule.backend === 'firewalld') reconcileFirewalld(rule, restore)
    else reconcileUfw(rule, restore)
  }
}

function firewallRecorder(dataRoot?: string) {
  if (!dataRoot) return (_rule: FirewallRule) => {}
  const rules = deploymentFirewall(dataRoot)
  return (rule: FirewallRule) => {
    const previous = rules.find(entry => firewallRuleIdentity(entry) === firewallRuleIdentity(rule))
    if (previous) previous.added ||= rule.added
    else rules.push(rule)
    atomicWrite(dataRoot, deploymentFirewallPath(dataRoot), JSON.stringify({ schemaVersion: 1, rules }, null, 2) + '\n', 0o600)
  }
}

function firewalldZones(host: string) {
  const wildcard = host === '0.0.0.0'
  const addresses = checked('ip', ['-j', 'address', 'show'])
  const interfaces = JSON.parse(addresses).filter((entry: any) => entry.addr_info?.some((address: any) => wildcard
    ? isIP(address.local) === 4 && !address.local.startsWith('127.') : address.local === host)).map((entry: any) => entry.ifname)
  if (!interfaces.length && !wildcard) throw new Error(`无法找到监听地址 ${host} 的网卡；请核对部署地址后配置防火墙`)
  const zones = new Set<string>()
  for (const iface of interfaces) {
    const lookup = command('firewall-cmd', [`--get-zone-of-interface=${iface}`])
    if (lookup.status !== 0 && lookup.status !== 2) throw new Error(`无法读取网卡 ${iface} 的防火墙区域`)
    const assigned = lookup.status === 0 ? lookup.stdout.trim() : ''
    zones.add(assigned && assigned !== 'no zone' ? assigned : checked('firewall-cmd', ['--get-default-zone']))
  }
  if (!zones.size) zones.add(checked('firewall-cmd', ['--get-default-zone']))
  return zones
}

function prepareFirewalld(host: string, ports: number[], record: (rule: FirewallRule) => void) {
  const zones = firewalldZones(host)
  for (const zone of zones) for (const port of ports) for (const permanent of [false, true]) {
    const rule: FirewallRule = { backend: 'firewalld', zone, permanent, port, added: false }
    rule.added = reconcileFirewalld(rule, true)
    record(rule)
  }
  return `firewalld ${[...zones].join('、')} 已放行 ${ports.join('、')}/tcp（即时及持久配置）`
}

/** 只开放部署所需的入口，不重载防火墙或暴露容器内部端口。 */
export function prepareDeploymentFirewall(host: string, ports: number[], dataRoot?: string): string {
  const unique = [...new Set(ports)], record = firewallRecorder(dataRoot)
  if (command('firewall-cmd', ['--state']).status === 0) return prepareFirewalld(host, unique, record)
  const ufw = command('ufw', ['status'])
  if (ufw.status === 0 && /^Status: active$/m.test(ufw.stdout)) {
    for (const port of unique) {
      const rule: FirewallRule = { backend: 'ufw', address: host === '0.0.0.0' ? 'any' : host, port, added: false }
      rule.added = reconcileUfw(rule, true)
      record(rule)
    }
    return `UFW 已放行 ${host} 的 ${unique.join('、')}/tcp`
  }
  return `未检测到活动 firewalld/UFW；仍需从客户端核对 ${host} 的 ${unique.join('、')}/tcp 可达性`
}
