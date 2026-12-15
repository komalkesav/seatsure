import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  // harness/ is the frozen stage 1 and 2 code; loadtest/ runs in k6, not Node.
  // .claude/ holds Claude Code's worktrees (other checkouts of this repo) and settings.
  { ignores: ['**/node_modules/', 'harness/', 'loadtest/', 'results/', 'web/dist/', '.claude/'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      // Express tells error handlers apart by their four parameters, so some go unused.
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
);
