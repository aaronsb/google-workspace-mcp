/**
 * A scratchpad records the accounts its imports read from, so removing an account
 * discards it, and discarding a scratchpad deletes the files its imports wrote
 * (ADR-206). Files it only references are the user's and stay.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { ScratchpadManager } from '../manager.js';

let mockEpoch = 0;
vi.mock('../../handler.js', () => ({
  getEpoch: () => mockEpoch,
}));

const ALICE = 'alice@example.com';
const BOB = 'bob@example.org';

let dir: string;

async function file(name: string): Promise<string> {
  const p = path.join(dir, name);
  await fs.writeFile(p, name);
  return p;
}

const exists = (p: string) => fs.stat(p).then(() => true, () => false);

function attachFile(mgr: ScratchpadManager, id: string, location: string, owned: boolean) {
  return mgr.attach(id, {
    source: owned ? 'import' : 'workspace',
    filename: path.basename(location),
    mimeType: 'application/pdf',
    size: 1,
    location,
    ...(owned ? { owned: true } : {}),
  })!.refId;
}

beforeEach(async () => {
  mockEpoch = 0;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gws-sp-accounts-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('source accounts', () => {
  it('removal discards a scratchpad an import filled from the account, and keeps the rest', () => {
    const mgr = new ScratchpadManager();
    const fromAlice = mgr.create({ content: 'email body' });
    mgr.recordSource(fromAlice, ALICE);
    const fromBob = mgr.create({ content: 'sheet rows' });
    mgr.recordSource(fromBob, BOB);
    const typed = mgr.create({ content: 'typed by the agent' });

    expect(mgr.discardByAccount(ALICE)).toBe(1);

    expect(mgr.get(fromAlice)).toBeNull();
    expect(mgr.get(fromBob)).not.toBeNull();
    expect(mgr.get(typed)).not.toBeNull();
  });

  it('a scratchpad holding content from two accounts goes when either is removed', () => {
    const mgr = new ScratchpadManager();
    const both = mgr.create();
    mgr.recordSource(both, ALICE);
    mgr.recordSource(both, BOB);

    expect(mgr.discardByAccount(BOB)).toBe(1);
    expect(mgr.get(both)).toBeNull();
  });

  it('a live binding still counts', () => {
    const mgr = new ScratchpadManager();
    const bound = mgr.create();
    mgr.setBinding(bound, { service: 'docs', resourceId: 'd1', account: ALICE });

    expect(mgr.discardByAccount(ALICE)).toBe(1);
  });
});

describe('files a scratchpad wrote', () => {
  it('discard deletes them, and leaves files it only references', async () => {
    const mgr = new ScratchpadManager();
    const id = mgr.create();
    const imported = await file('imported.pdf');
    const referenced = await file('users-own.pdf');
    attachFile(mgr, id, imported, true);
    attachFile(mgr, id, referenced, false);

    mgr.discard(id);

    expect(await exists(imported)).toBe(false);
    expect(await exists(referenced)).toBe(true);
  });

  it('removal of the source account deletes them', async () => {
    const mgr = new ScratchpadManager();
    const id = mgr.create();
    mgr.recordSource(id, ALICE);
    const imported = await file('imported.png');
    attachFile(mgr, id, imported, true);

    mgr.discardByAccount(ALICE);

    expect(await exists(imported)).toBe(false);
  });

  it('a released file stays: it is where the user asked for it', async () => {
    const mgr = new ScratchpadManager();
    const id = mgr.create();
    const imported = await file('kept.pdf');
    const refId = attachFile(mgr, id, imported, true);

    mgr.releaseAttachmentFile(id, refId);
    mgr.discard(id);

    expect(await exists(imported)).toBe(true);
  });

  it('expiry frees memory only', async () => {
    const mgr = new ScratchpadManager();
    const id = mgr.create();
    const imported = await file('aged.pdf');
    attachFile(mgr, id, imported, true);

    mockEpoch = 1000;
    expect(mgr.get(id)).toBeNull();
    expect(await exists(imported)).toBe(true);
  });
});
