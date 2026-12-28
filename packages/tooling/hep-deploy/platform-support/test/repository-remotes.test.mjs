import assert from 'node:assert/strict'
import test from 'node:test'
import { repositoryIdentity, sameRepositorySource } from '@harness-engineering-platform/hep-context/repository-remotes'

test('仅同一主站和项目可替换 Git 传输方式', () => {
  const primary = 'git@github.com:wr5912/business-agents.git'
  assert.equal(repositoryIdentity(primary), repositoryIdentity('ssh://git@github.com/wr5912/business-agents.git'))
  assert.equal(sameRepositorySource(primary, 'https://github.com/wr5912/business-agents'), true)
  for (const url of ['http://172.16.138.233/ai-soc/business-agents.git', 'https://github.com/another/business-agents',
    'https://github.com/wr5912/business-agents?token=fixture', 'file:///opt/business-agents']) {
    assert.equal(sameRepositorySource(url, primary), false)
  }
})
