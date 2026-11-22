import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import tseslint from 'typescript-eslint'

const program = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

export default [{
  files: ['platform/plugin/src/**/*.{ts,tsx}'],
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: {
      project: ['./platform/plugin/tsconfig.json', './platform/check/isolation-tsconfig.json'],
      tsconfigRootDir: program,
    },
  },
  plugins: { '@typescript-eslint': tseslint.plugin },
  rules: {
    '@typescript-eslint/no-floating-promises': ['error', {
      ignoreVoid: false,
      allowForKnownSafeCalls: [
        { from: 'file', name: 'background', path: 'platform/plugin/src/background.ts' },
        { from: 'file', name: 'background', path: 'platform/plugin/src/modules/service.ts' },
      ],
    }],
    '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],
  },
}]
