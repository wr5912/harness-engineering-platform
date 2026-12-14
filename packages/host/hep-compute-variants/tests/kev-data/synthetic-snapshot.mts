import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { saveJson } from '../../src/kev-data/dataset-stage.mts'
import { sha } from '../../src/kev-data/native-input.mts'

export function makeSyntheticSnapshot(root: string, configPath: string, initFrom: string) {
  const path = join(root, 'local-checkpoint')
  mkdirSync(path)
  const files = new Map([
    ['head.pt', Buffer.from('synthetic-head-not-a-torch-checkpoint\n')],
    ['adapter_model.safetensors', Buffer.from('synthetic-weights-not-a-safetensors-file\n')],
    ['adapter_config.json', Buffer.from('{"synthetic":true}\n')],
    ['training_config.json', readFileSync(configPath)],
  ])
  const siblings = Array.from(files, ([rfilename, raw]) => {
    writeFileSync(join(path, rfilename), raw)
    const size = raw.length
    if (rfilename === 'head.pt' || rfilename === 'adapter_model.safetensors') {
      return { rfilename, size, lfs: { sha256: sha(raw), size } }
    }
    const blobId = createHash('sha1').update(`blob ${size}\0`).update(raw).digest('hex')
    return { rfilename, size, blobId }
  })
  const [id, shaRevision] = initFrom.split('@')
  const repository_metadata_path = join(root, 'repository-metadata.json')
  saveJson(repository_metadata_path, { id, sha: shaRevision, siblings })
  return { path, repository_metadata_path, repository_metadata_sha256: sha(readFileSync(repository_metadata_path)) }
}
