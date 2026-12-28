import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { deploymentFirewall, prepareDeploymentFirewall, reconcileDeploymentFirewall } from '../firewall.mts'

test('防火墙备份只移除本次安装新增的规则，恢复时可重放', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-firewall-test-'))
  const backend = join(root, 'firewall-cmd'), address = join(root, 'ip'), rules = join(root, 'rules.json')
  const dataRoot = join(root, 'data'), previous = process.env.PATH
  t.after(() => { process.env.PATH = previous; rmSync(root, { recursive: true, force: true }) })
  writeFileSync(rules, JSON.stringify(['active:17981/tcp']))
  writeFileSync(address, '#!/bin/sh\nprintf "%s\\n" \'[{"ifname":"eth-fixture","addr_info":[{"local":"192.0.2.2"}]}]\'\n')
  writeFileSync(backend, `#!${process.execPath}\nconst fs=require('node:fs'), args=process.argv.slice(2);\nconst path=${JSON.stringify(rules)};\nif(args.includes('--state'))process.exit(0);\nif(args.some(arg=>arg.startsWith('--get-zone-of-interface='))){console.log('public');process.exit(0)}\nconst entries=new Set(JSON.parse(fs.readFileSync(path,'utf8')));\nconst item=args.find(arg=>/^--(?:query|add|remove)-port=/.test(arg));\nif(!item)process.exit(2);\nconst key=(args.includes('--permanent')?'permanent':'active')+':'+item.split('=')[1];\nif(item.startsWith('--query'))process.exit(entries.has(key)?0:1);\nif(item.startsWith('--add'))entries.add(key); else entries.delete(key);\nfs.writeFileSync(path,JSON.stringify([...entries]));\n`)
  for (const path of [backend, address]) chmodSync(path, 0o755)
  process.env.PATH = root + ':' + previous
  prepareDeploymentFirewall('192.0.2.2', [17981], dataRoot)
  const ledger = deploymentFirewall(dataRoot)
  assert.deepEqual(ledger.map(rule => [rule.permanent, rule.added]), [[false, false], [true, true]])
  prepareDeploymentFirewall('192.0.2.2', [17981], dataRoot)
  assert.deepEqual(deploymentFirewall(dataRoot), ledger)
  reconcileDeploymentFirewall(ledger, false)
  reconcileDeploymentFirewall(ledger, false)
  assert.deepEqual(JSON.parse(readFileSync(rules, 'utf8')), ['active:17981/tcp'])
  reconcileDeploymentFirewall(ledger, true)
  assert.deepEqual(JSON.parse(readFileSync(rules, 'utf8')), ['active:17981/tcp', 'permanent:17981/tcp'])
})
