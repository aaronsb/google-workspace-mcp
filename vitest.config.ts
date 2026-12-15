import { defineConfig, configDefaults } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Repo-wide, matching jest's old testMatch — a test added outside src/
    // must not be silently skipped.
    include: ['**/__tests__/**/*.test.ts'],
    // Keep vitest's defaults (node_modules and .git anywhere) and add our build output,
    // which holds compiled copies of the tests themselves, and agent worktrees: each
    // is another checkout with its own copy of every test, which a path filter such
    // as `src/__tests__/server` also matches (#273).
    exclude: [...configDefaults.exclude, 'build/**', 'mcpb/**', '.claude/worktrees/**'],
    // Replaces testSetup.ts's `beforeEach(() => jest.clearAllMocks())`
    clearMocks: true,
    // NOTE: file parallelism stays ON here. The integration suites hit live Google
    // APIs on one shared OAuth credential, so *they* must run serially — but they
    // are the only ones, and forcing the whole suite serial slows the mocked suite
    // CI actually runs. `npm run test:integration` passes --no-file-parallelism
    // instead.
  },
});
