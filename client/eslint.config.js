import tsPlugin from '@typescript-eslint/eslint-plugin'
import prettier from 'eslint-config-prettier/flat'
import { builtinRules } from 'eslint/use-at-your-own-risk'

// [自訂] ESLint 10 不讀 .eslintrc.cjs，也不附帶 @eslint/js。
// 改從內建規則的 recommended 標記取得 eslint:recommended，不必新增依賴。
const eslintRecommended = Object.fromEntries(
  [...builtinRules]
    .filter(([, rule]) => rule.meta.docs?.recommended)
    .map(([name]) => [name, 'error']),
)

export default [
  { ignores: ['**/dist/', '**/node_modules/', '**/*.js', '**/*.cjs'] },
  {
    // 舊格式預設不回報多餘的 eslint-disable，維持相同。
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    languageOptions: {
      ecmaVersion: 2020,
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: eslintRecommended,
  },
  ...tsPlugin.configs['flat/recommended'],
  prettier,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
      'no-console': 'off',
    },
  },
]
