// @ts-check
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  { ignores: ['node_modules/**'] },
  {
    files: ['**/*.{js,mjs,ts}'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
  },
  {
    // Service-role credentials are server-only: nothing outside src/server may read them.
    files: ['src/**/*.ts'],
    ignores: ['src/server/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[object.object.name='process'][object.property.name='env']",
          message: 'Read environment/secrets only from src/server (server-only boundary).',
        },
      ],
      'no-restricted-imports': [
        'error',
        { patterns: [{ group: ['**/server/**'], message: 'Client/shared code must not import server-only modules.' }] },
      ],
    },
  },
);
