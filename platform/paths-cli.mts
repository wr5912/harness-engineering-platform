import { paths } from './paths.mts'

try {
  if (process.argv.slice(2).every(value => value === '--json')) console.log(JSON.stringify(paths(), null, 2))
  else throw new Error('使用 hep paths --json')
} catch (error) {
  console.error(`hep paths: ${(error as Error).message}`)
  process.exitCode = 2
}
