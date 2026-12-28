import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import tseslint from 'typescript-eslint'
import { promiseSourcePatterns } from './isolation.mts'

const program = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

export default [{
  files: promiseSourcePatterns,
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: {
      project: ['./tsconfig.platform.json'],
      tsconfigRootDir: program,
    },
  },
  plugins: { '@typescript-eslint': tseslint.plugin },
  rules: {
    '@typescript-eslint/no-floating-promises': ['error', {
      ignoreVoid: false,
      allowForKnownSafeCalls: [
        { from: 'file', name: 'background', path: 'packages/host/hep-context/contracts/background.ts' },
        { from: 'file', name: 'background', path: 'packages/host/hep-web/src/host-services.ts' },
      ],
    }],
    '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],
  },
}]
