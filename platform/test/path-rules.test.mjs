import assert from 'node:assert/strict'
import test from 'node:test'
import { pathsCheck } from '../check/path-rules.mts'

test('按源码结构统计重复路径，并保留制品的相对合同字面量', () => {
  const files = new Map([
    ['platform/deploy/probe.mts', "const directory = join(assetRoot, '.local/artifacts')\nconst member = '.local/bundle-member'\nconst home = homedir()"],
    ['platform/paths.mts', "return join(root, '.local')"],
    ['runtime/adapters/example.py', 'cache = root / ".local/cache"\nhome = Path.home()'],
    ['platform/tool-wrapper.sh', 'cache="$root/.local/cache"\n# "$root/.local/comment"'],
  ])
  const found = pathsCheck.run({ files: [...files.keys()], read: path => Buffer.from(files.get(path)) })
  assert.deepEqual(found.map(({ path, line, metric }) => [path, line, metric]), [
    ['platform/deploy/probe.mts', 1, 'local-path'],
    ['platform/deploy/probe.mts', 3, 'home-root'],
    ['runtime/adapters/example.py', 1, 'local-path'],
    ['runtime/adapters/example.py', 2, 'home-root'],
    ['platform/tool-wrapper.sh', 1, 'local-path'],
  ])
})
