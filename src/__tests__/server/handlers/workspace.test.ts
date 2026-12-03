/**
 * manage_workspace works in one account's folder (ADR-206). Files from before
 * per-account folders stay at the root: listed apart, readable, deletable, and never a
 * way into another account's folder.
 *
 * Real temporary directories throughout; nothing about the file system is mocked.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { handleWorkspace } from '../../../server/handlers/workspace.js';

const ALICE = 'alice@example.com';
const BOB = 'bob@example.org';

const base = path.join(os.tmpdir(), `gws-ws-handler-${process.pid}-${Date.now()}`);
const root = path.join(base, 'workspace');
const aliceDir = path.join(root, 'alice_at_example_dot_com');
const bobDir = path.join(root, 'bob_at_example_dot_org');
const saved = { ws: process.env.WORKSPACE_DIR, config: process.env.XDG_CONFIG_HOME };

async function write(p: string, content = 'x'): Promise<void> {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, content);
}

beforeEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
  process.env.WORKSPACE_DIR = root;
  process.env.XDG_CONFIG_HOME = path.join(base, 'config');
  await write(path.join(base, 'config', 'google-workspace-mcp', 'accounts.json'),
    JSON.stringify({ accounts: [{ email: ALICE, category: 'personal' }, { email: BOB, category: 'work' }] }));
  await write(path.join(bobDir, 'secret.txt'), 'bob only');
  await write(path.join(root, 'old-invoice.txt'), 'from an earlier release');
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

afterAll(() => {
  for (const [key, value] of [['WORKSPACE_DIR', saved.ws], ['XDG_CONFIG_HOME', saved.config]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('writes', () => {
  it('land in the account\'s folder', async () => {
    const result = await handleWorkspace({ operation: 'write', email: ALICE, filename: 'notes/today.md', content: 'hi' });

    expect(result.refs.path).toBe(path.join(aliceDir, 'notes', 'today.md'));
    await expect(fs.readFile(path.join(aliceDir, 'notes', 'today.md'), 'utf8')).resolves.toBe('hi');
  });

  it('need an account', async () => {
    await expect(handleWorkspace({ operation: 'write', filename: 'x.md', content: 'hi' }))
      .rejects.toThrow(/email is required for write/);
  });

  it('mkdir, compress and decompress stay in the folder too', async () => {
    await handleWorkspace({ operation: 'mkdir', email: ALICE, path: 'archive' });
    await handleWorkspace({ operation: 'write', email: ALICE, filename: 'data.txt', content: 'abc' });
    await handleWorkspace({ operation: 'compress', email: ALICE, filename: 'data.txt' });
    await handleWorkspace({ operation: 'decompress', email: ALICE, filename: 'data.txt.gz', destination: 'archive/data.txt' });

    expect((await fs.readdir(aliceDir, { recursive: true })).sort())
      .toEqual(['archive', path.join('archive', 'data.txt'), 'data.txt', 'data.txt.gz']);
    expect((await fs.stat(path.join(aliceDir, 'archive'))).mode & 0o777).toBe(0o700);
  });
});

describe('the account a call names', () => {
  it('is the registered spelling, whatever case the call used', async () => {
    const result = await handleWorkspace({ operation: 'write', email: 'Alice@Example.COM', filename: 'note.md', content: 'hi' });

    expect(result.refs.path).toBe(path.join(aliceDir, 'note.md'));
    expect((await fs.readdir(root)).sort()).toEqual(['alice_at_example_dot_com', 'bob_at_example_dot_org', 'old-invoice.txt']);
    await expect(handleWorkspace({ operation: 'read', email: 'BOB@Example.org', filename: 'secret.txt' }))
      .resolves.toMatchObject({ refs: { content: 'bob only' } });
  });

  const unregistered = 'carol@example.net';
  const calls: Record<string, Record<string, unknown>> = {
    read: { filename: 'old-invoice.txt' },
    list: {},
    write: { filename: 'x.md', content: 'hi' },
    delete: { filename: 'x.md' },
    mkdir: { path: 'archive' },
    move: { source: 'old-invoice.txt', destination: 'kept.txt' },
    compress: { filename: 'old-invoice.txt' },
    decompress: { filename: 'old-invoice.txt.gz' },
  };
  it.each(Object.entries(calls))('must be registered for %s, and nothing is created for one that is not', async (operation, params) => {
    await expect(handleWorkspace({ operation, email: unregistered, ...params }))
      .rejects.toThrow(/carol@example\.net is not a registered account.*manage_accounts list/);
    expect((await fs.readdir(root)).sort()).toEqual(['bob_at_example_dot_org', 'old-invoice.txt']);
  });
});

describe('reads', () => {
  it('cannot reach another account\'s file by climbing out', async () => {
    await expect(handleWorkspace({ operation: 'read', email: ALICE, filename: '../bob_at_example_dot_org/secret.txt' }))
      .rejects.toThrow(/traversal/);
  });

  it('cannot reach another account\'s file by absolute path', async () => {
    await expect(handleWorkspace({ operation: 'read', email: ALICE, filename: path.join(bobDir, 'secret.txt') }))
      .rejects.toThrow(`No file at that path in the workspace folder of ${ALICE}: workspace names are relative`);
  });

  it('cannot reach another account\'s file through a symlink', async () => {
    await fs.mkdir(aliceDir, { recursive: true });
    await fs.symlink(path.join(bobDir, 'secret.txt'), path.join(aliceDir, 'peek.txt'));

    await expect(handleWorkspace({ operation: 'read', email: ALICE, filename: 'peek.txt' }))
      .rejects.toThrow(/Symlink escape/);
  });

  it('cannot reach an account\'s folder by naming it without an account', async () => {
    await expect(handleWorkspace({ operation: 'read', filename: 'bob_at_example_dot_org/secret.txt' }))
      .rejects.toThrow(/not a file from before per-account folders/);
  });

  it('fall back to a root file from before per-account folders, and say so', async () => {
    const result = await handleWorkspace({ operation: 'read', email: ALICE, filename: 'old-invoice.txt' });

    expect(result.refs).toMatchObject({ path: path.join(root, 'old-invoice.txt'), legacy: true });
    expect(result.text).toContain('from before per-account folders');
    expect(result.text).toContain('from an earlier release');
  });

  it('read a root file without an account', async () => {
    const result = await handleWorkspace({ operation: 'read', filename: 'old-invoice.txt' });
    expect(result.refs).toMatchObject({ legacy: true, content: 'from an earlier release' });
  });
});

// On a case-insensitive file system (WSL /mnt/c, exFAT, SMB, ext4 casefold) a name
// spelled in another case opens Bob's folder, and Linux realpath keeps the case it was
// given. A directory literally named in upper case stands in for that view here: if the
// server treated the name as a root file, these calls would reach Bob's files.
describe('an account folder named in another case', () => {
  const bobUpper = path.join(root, 'BOB_AT_EXAMPLE_DOT_ORG');

  beforeEach(async () => {
    await write(path.join(bobUpper, 'payroll.pdf'), 'bob payroll');
  });

  it('is not a root file to read', async () => {
    await expect(handleWorkspace({ operation: 'read', filename: 'BOB_AT_EXAMPLE_DOT_ORG/payroll.pdf' }))
      .rejects.toThrow(/not a file from before per-account folders/);
    await expect(handleWorkspace({ operation: 'read', filename: 'Bob_At_Example_Dot_Org/payroll.pdf' }))
      .rejects.toThrow(/not a file from before per-account folders/);
  });

  it('is not a root file to fall back to, and the refusal says so in a sentence', async () => {
    for (const name of ['BOB_AT_EXAMPLE_DOT_ORG/payroll.pdf', 'Bob_At_Example_Dot_Org/payroll.pdf']) {
      const message = await handleWorkspace({ operation: 'read', email: ALICE, filename: name })
        .then(() => 'read succeeded', (err: Error) => err.message);
      expect(message).toBe(
        `No file named "${name}" in the workspace folder of ${ALICE}. ` +
        `manage_workspace list with email ${ALICE} shows the files there.`);
      expect(message).not.toContain(base);
    }
  });

  it('is not a root folder to list', async () => {
    await expect(handleWorkspace({ operation: 'list', path: 'BOB_AT_EXAMPLE_DOT_ORG' }))
      .rejects.toThrow(/account's workspace folder/);
  });

  it('is not a root folder to delete', async () => {
    await expect(handleWorkspace({ operation: 'delete', filename: 'BOB_AT_EXAMPLE_DOT_ORG' }))
      .rejects.toThrow(/account's workspace folder/);
    await expect(fs.readFile(path.join(bobUpper, 'payroll.pdf'), 'utf8')).resolves.toBe('bob payroll');
  });

  it('is left out of the root files a list shows', async () => {
    const result = await handleWorkspace({ operation: 'list', email: ALICE });
    expect(result.refs.legacy).toEqual(['old-invoice.txt']);
    expect(result.text).not.toContain('payroll');
  });
});

// Without `email`, read and delete reach only root files. A file the server saved for an
// account is not one, and a bare ENOENT on the root path does not say so.
describe('a name the root does not hold, without an account', () => {
  beforeEach(async () => {
    await write(path.join(aliceDir, 'report.pdf'), 'alice report');
    await write(path.join(aliceDir, 'other.txt'), 'alice other');
  });

  for (const operation of ['read', 'delete']) {
    it(`${operation} names the accounts whose folder holds it, and nothing else`, async () => {
      await write(path.join(bobDir, 'report.pdf'), 'bob report');
      const call = handleWorkspace({ operation, filename: 'report.pdf' });

      await expect(call).rejects.toThrow(
        `"report.pdf" is not a file from before per-account folders. ` +
        `The folders of ${ALICE} and ${BOB} hold a file of that name: pass email to ${operation} it.`);
      const message = await call.catch((err: Error) => err.message);
      expect(message).not.toContain(root);
      expect(message).not.toContain('other.txt');
      expect(message).not.toMatch(/ENOENT/);
      await expect(fs.readFile(path.join(aliceDir, 'report.pdf'), 'utf8')).resolves.toBe('alice report');
    });

    it(`${operation} says to pass email when no account holds it either`, async () => {
      await expect(handleWorkspace({ operation, filename: 'missing.pdf' })).rejects.toThrow(
        `"missing.pdf" is not a file from before per-account folders. ` +
        'Files the server saves are kept in the folder of the account they belong to: pass email to name it.');
    });
  }

  it('read names the one account whose folder holds it', async () => {
    await expect(handleWorkspace({ operation: 'read', filename: 'report.pdf' })).rejects.toThrow(
      `The folder of ${ALICE} holds a file of that name: pass email to read it.`);
  });
});

describe('list', () => {
  it('shows one account\'s files, and only a count of the older root files', async () => {
    await write(path.join(aliceDir, 'mine.txt'), 'alice');

    const result = await handleWorkspace({ operation: 'list', email: ALICE });

    expect(result.refs).toMatchObject({ account: ALICE, entries: ['mine.txt'], legacy: ['old-invoice.txt'] });
    expect(result.text).toContain('- mine.txt (5 B)');
    expect(result.text).toContain(
      '_Also in the workspace: 1 file from before per-account folders, not tied to any account. ' +
      '`list` without `email` shows them._');
    expect(result.text).not.toContain('old-invoice.txt');
    expect(result.text).not.toContain('secret.txt');
  });

  it('without an account, summarizes each account folder and lists the older files', async () => {
    await write(path.join(aliceDir, 'mine.txt'), 'alice');

    const result = await handleWorkspace({ operation: 'list' });

    expect(result.refs.accounts).toEqual([
      { email: ALICE, folder: 'alice_at_example_dot_com', files: 1 },
      { email: BOB, folder: 'bob_at_example_dot_org', files: 1 },
    ]);
    expect(result.refs.legacy).toEqual(['old-invoice.txt']);
    expect(result.text).toContain(`- ${BOB}/ (1 file)`);
    expect(result.text).not.toContain('secret.txt');
  });
});

describe('delete and move', () => {
  it('delete without an account removes a root file', async () => {
    await handleWorkspace({ operation: 'delete', filename: 'old-invoice.txt' });
    await expect(fs.stat(path.join(root, 'old-invoice.txt'))).rejects.toThrow(/ENOENT/);
  });

  it('delete without an account never removes an account\'s folder', async () => {
    await expect(handleWorkspace({ operation: 'delete', filename: 'bob_at_example_dot_org' }))
      .rejects.toThrow(/account's workspace folder/);
    await expect(fs.readFile(path.join(bobDir, 'secret.txt'), 'utf8')).resolves.toBe('bob only');
  });

  it('delete with an account works only inside its folder', async () => {
    await expect(handleWorkspace({ operation: 'delete', email: ALICE, filename: '../bob_at_example_dot_org' }))
      .rejects.toThrow(/traversal/);
    await expect(fs.readFile(path.join(bobDir, 'secret.txt'), 'utf8')).resolves.toBe('bob only');
  });

  it('move adopts a root file into the account\'s folder', async () => {
    await handleWorkspace({ operation: 'move', email: ALICE, source: 'old-invoice.txt', destination: 'invoices/old.txt' });

    await expect(fs.readFile(path.join(aliceDir, 'invoices', 'old.txt'), 'utf8')).resolves.toBe('from an earlier release');
    await expect(fs.stat(path.join(root, 'old-invoice.txt'))).rejects.toThrow(/ENOENT/);
  });
});

// A workspace from before per-account folders can hold hundreds of files. A listing is
// paid for in the agent's context on every call, so the older files are counted, and
// their directories collapsed, rather than listed one by one.
describe('list, with many files from before per-account folders', () => {
  const statement = (i: number) => `statement-${String(i).padStart(3, '0')}.pdf`;

  beforeEach(async () => {
    await fs.mkdir(path.join(root, 'hd'), { recursive: true });
    await fs.mkdir(path.join(root, 'lowes'), { recursive: true });
    await Promise.all([
      ...Array.from({ length: 200 }, (_, i) => fs.writeFile(path.join(root, 'hd', statement(i)), Buffer.alloc(25_600))),
      ...Array.from({ length: 40 }, (_, i) => fs.writeFile(path.join(root, 'lowes', `receipt-${i}.txt`), 'r'.repeat(100))),
    ]);
    await write(path.join(aliceDir, 'mine.txt'), 'alice');
  });

  it('with an account, counts them in one line and lists none', async () => {
    const result = await handleWorkspace({ operation: 'list', email: ALICE });

    expect(result.text).toContain('- mine.txt (5 B)');
    expect(result.text).toContain('_Also in the workspace: 241 files from before per-account folders');
    expect(result.text).not.toContain('statement-');
    expect(result.text).not.toContain('receipt-');
    expect(result.text).not.toContain('hd/');
    expect(result.text.split('\n').length).toBeLessThan(10);
  });

  it('without an account, shows each directory as one line with its count and size', async () => {
    const result = await handleWorkspace({ operation: 'list' });

    expect(result.text).toContain('### From before per-account folders (241 files, 2 directories)');
    expect(result.text).toContain('- hd/ (200 files, 4.9 MB)');
    expect(result.text).toContain('- lowes/ (40 files, 3.9 KB)');
    expect(result.text).toContain('- old-invoice.txt (23 B)');
    expect(result.text).toContain('Pass `path` to list a directory\'s files.');
    expect(result.text).not.toContain('statement-');
    expect(result.text).not.toContain('receipt-');
    expect(result.text.split('\n').length).toBeLessThan(20);
  });

  it('without an account, path lists one directory in full', async () => {
    const result = await handleWorkspace({ operation: 'list', path: 'hd' });

    expect(result.text.split('\n').filter(line => line.startsWith('- statement-'))).toHaveLength(200);
    expect(result.text).toContain('- statement-199.pdf (25.0 KB)');
    expect(result.text).not.toContain('receipt-');
  });
});

describe('list, with a large account folder', () => {
  beforeEach(async () => {
    await Promise.all(Array.from({ length: 150 }, (_, i) =>
      write(path.join(aliceDir, 'inbox', `msg-${i}.eml`), 'm')));
    await write(path.join(aliceDir, 'notes.md'), 'n');
  });

  it('shows each directory as one line past 100 entries, and says how to see the rest', async () => {
    const result = await handleWorkspace({ operation: 'list', email: ALICE });

    expect(result.text).toContain('## Workspace: alice@example.com (151 files, 1 directory)');
    expect(result.text).toContain('- inbox/ (150 files, 150 B)');
    expect(result.text).toContain('- notes.md (1 B)');
    expect(result.text).toContain('_More than 100 entries, so each directory is one line here: pass `path` to list one._');
    expect(result.text).not.toContain('msg-');
  });

  it('lists a directory in full when path names it', async () => {
    const result = await handleWorkspace({ operation: 'list', email: ALICE, path: 'inbox' });

    expect(result.text.split('\n').filter(line => line.startsWith('- msg-'))).toHaveLength(150);
  });
});

// A name in neither the account's folder nor, where the read falls back, the root is
// said in a sentence: no raw ENOENT, and no absolute path.
describe('a name found nowhere, with an account', () => {
  async function failure(params: Record<string, unknown>): Promise<string> {
    return handleWorkspace(params).then(() => 'succeeded', (err: Error) => err.message);
  }

  it('read says where it looked', async () => {
    const message = await failure({ operation: 'read', email: ALICE, filename: 'reports/x.pdf' });

    expect(message).toBe(
      `No file named "reports/x.pdf" in the workspace folder of ${ALICE}, nor among the files from before ` +
      `per-account folders. manage_workspace list with email ${ALICE} shows the files there.`);
    expect(message).not.toContain(base);
  });

  it('read of a name under another account\'s folder still refuses, in a sentence', async () => {
    const message = await failure({ operation: 'read', email: ALICE, filename: 'bob_at_example_dot_org/secret.txt' });

    expect(message).toBe(
      `No file named "bob_at_example_dot_org/secret.txt" in the workspace folder of ${ALICE}. ` +
      `manage_workspace list with email ${ALICE} shows the files there.`);
    expect(message).not.toContain('bob only');
  });

  it('delete says the folder holds no such file', async () => {
    const message = await failure({ operation: 'delete', email: ALICE, filename: 'x.pdf' });

    expect(message).toBe(
      `No file named "x.pdf" in the workspace folder of ${ALICE}. ` +
      `manage_workspace list with email ${ALICE} shows the files there.`);
  });

  it('delete points to a root file of that name, and leaves it', async () => {
    const message = await failure({ operation: 'delete', email: ALICE, filename: 'old-invoice.txt' });

    expect(message).toContain(`No file named "old-invoice.txt" in the workspace folder of ${ALICE}.`);
    expect(message).toContain('A file of that name from before per-account folders is deleted without email.');
    expect(message).not.toContain(base);
    await expect(fs.readFile(path.join(root, 'old-invoice.txt'), 'utf8')).resolves.toBe('from an earlier release');
  });

  it('move and compress say the same', async () => {
    for (const params of [
      { operation: 'move', email: ALICE, source: 'x.pdf', destination: 'y.pdf' },
      { operation: 'compress', email: ALICE, filename: 'x.pdf' },
    ]) {
      const message = await failure(params);
      expect(message).toMatch(/^No file named "x\.pdf" in the workspace folder of alice@example\.com, nor among/);
      expect(message).not.toContain(base);
    }
  });
});
