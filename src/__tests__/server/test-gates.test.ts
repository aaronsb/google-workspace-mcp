/**
 * scripts/check-test-gates.mjs fails when a test file is collected by no gate. These
 * fixtures make it fire, and check that an agent worktree under .claude/worktrees/ is
 * neither collected by vitest nor reported by the gate (#273). Each fixture costs a
 * vitest launch or two, so the checks share three fixtures rather than one each.
 * `make check` and CI run the gate on the repository itself as their own step.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(__dirname, '../../..');
const SCRIPT = join(REPO, 'scripts/check-test-gates.mjs');
const VITEST = join(REPO, 'node_modules/vitest/vitest.mjs');
const TEST = "import { it } from 'vitest';\nit('runs', () => {});\n";
const SPAWN = { encoding: 'utf8', timeout: 50_000 } as const;

const dirs: string[] = [];

/** A small repo: the real vitest.config.ts, one gate (`npm test` on src/__tests__/server), and the given files. */
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'test-gates-'));
  dirs.push(root);
  copyFileSync(join(REPO, 'vitest.config.ts'), join(root, 'vitest.config.ts'));
  symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'));
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'vitest run src/__tests__/server' } }),
    '.github/workflows/ci.yml': 'jobs:\n  test:\n    steps:\n      - run: npm test\n',
    'src/__tests__/server/a.test.ts': TEST,
    ...files,
  };
  for (const [path, body] of Object.entries(all)) {
    const full = join(root, path);
    mkdirSync(resolve(full, '..'), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
}

function gate(root: string) {
  const r = spawnSync(process.execPath, [SCRIPT, root], SPAWN);
  if (r.error) throw r.error;
  return { status: r.status, out: r.stdout + r.stderr };
}

/** What vitest collects in the fixture for these path filters (none: `npm run test:all`). */
function collected(root: string, ...filters: string[]): string[] {
  const r = spawnSync(process.execPath, [VITEST, 'list', '--filesOnly', ...filters], { ...SPAWN, cwd: root });
  if (r.error) throw r.error;
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean).sort();
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Neither ours nor run by anything: a worktree's packages and its copy of the tests, and a nested package. */
const NOT_OURS = {
  '.claude/worktrees/review/node_modules/zod/x.test.js': TEST,
  '.claude/worktrees/review/src/__tests__/server/a.test.ts': TEST,
  'src/vendor/node_modules/pkg/x.test.js': TEST,
};

describe('check-test-gates', { timeout: 60_000 }, () => {
  it('stays green with an agent worktree and a nested node_modules present', () => {
    const r = gate(fixture(NOT_OURS));
    expect(r.out).toContain('check-test-gates: 1 test files, all collected by a gate.');
    expect(r.status).toBe(0);
  });

  it('reports exactly the uncollected test files that are ours', () => {
    const r = gate(fixture({
      ...NOT_OURS,
      'src/orphan.test.ts': TEST,
      // Only the root-level .claude/worktrees is skipped: not the rest of .claude, not
      // a directory named worktrees, not a .claude/worktrees deeper down.
      '.claude/ways/x.test.ts': TEST,
      'src/worktrees/orphan.test.ts': TEST,
      'src/.claude/worktrees/orphan.test.ts': TEST,
    }));
    expect(r.status).toBe(1);
    const reported = r.out.split('\n').filter((l) => /^ {2}\S+\.test\.\w+$/.test(l)).map((l) => l.trim()).sort();
    expect(reported).toEqual([
      '.claude/ways/x.test.ts',
      'src/.claude/worktrees/orphan.test.ts',
      'src/orphan.test.ts',
      'src/worktrees/orphan.test.ts',
    ]);
  });

  it('vitest excludes the root-level .claude/worktrees and node_modules, nothing else', () => {
    const root = fixture({
      ...NOT_OURS,
      'src/__tests__/server/node_modules/d.test.ts': TEST,
      '.claude/ways/__tests__/x.test.ts': TEST,
      'src/__tests__/server/worktrees/b.test.ts': TEST,
      'src/__tests__/server/.claude/worktrees/c.test.ts': TEST,
    });
    const ours = [
      'src/__tests__/server/.claude/worktrees/c.test.ts',
      'src/__tests__/server/a.test.ts',
      'src/__tests__/server/worktrees/b.test.ts',
    ];
    expect(collected(root, 'src/__tests__/server')).toEqual(ours);
    expect(collected(root)).toEqual(['.claude/ways/__tests__/x.test.ts', ...ours]);
  });
});
