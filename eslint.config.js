import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', 'coverage/**', 'target/**', 'node_modules/**', '.stryker-tmp/**', 'reports/**', 'packages/console/src/components/ui/**'] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      // The wall must never swallow a failure or widen a type silently.
      '@typescript-eslint/no-explicit-any': 'error',
      // No code from strings, and no weak randomness: every random value comes from node:crypto (ASVS V1.3.2, V11.5.1).
      'no-eval': 'error', 'no-implied-eval': 'off', '@typescript-eslint/no-implied-eval': 'error', 'no-new-func': 'error',
      'no-restricted-properties': ['error', { object: 'Math', property: 'random', message: 'Use node:crypto for random values.' }],
      // SQL is never built from values: every statement is a fixed string, and values are bound (ASVS V1.2.4).
      'no-restricted-syntax': ['error', {
        selector: "CallExpression[callee.property.name=/^(prepare|exec)$/] > :matches(TemplateLiteral[expressions.length>0], BinaryExpression[operator='+'])",
        message: 'SQL is a fixed string with bound values: no interpolation or concatenation.',
      }],
      '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: true }],
      'no-console': 'error',
    },
  },
  {
    files: ['packages/core/src/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [{ group: ['node:fs', 'node:fs/*', 'node:sqlite', 'node:child_process', 'node:net', 'node:http', 'node:https', 'node:dgram', 'node:worker_threads', 'node:process'], message: '@aas/core is pure: no filesystem, database, process or network access (put it in @aas/store or the service).' }] }],
    },
  },
  {
    // Tests wrap calls in thunks (`() => checkAward(...)`) to assert refusals; that is not a confusing void.
    files: ['**/test/**/*.ts'],
    rules: { '@typescript-eslint/no-confusing-void-expression': 'off' },
  },
  {
    // React event handlers are arrow shorthands that return a setter's void (`onClick={() => setOpen(true)}`).
    files: ['packages/console/**/*.ts', 'packages/console/**/*.tsx'],
    rules: { '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }] },
  },
  { files: ['**/*.js', '**/*.mjs'], ...tseslint.configs.disableTypeChecked },
  { files: ['scripts/**/*.mjs'], languageOptions: { globals: { process: 'readonly' } } },
);
