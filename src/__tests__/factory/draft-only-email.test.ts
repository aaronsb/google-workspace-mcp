import { afterEach, beforeEach, describe, expect, it, vi, type MockedFunction } from 'vitest';

// The Google API client is the one seam (ADR-103): what reaches it decides whether
// mail was sent or drafted. The policy, the generated handler, the Gmail patch and
// the mail helper all run for real.
vi.mock('../../google/client.js');
// queue.js imports handler.js for the epoch counter; stub just that, as queue.test.ts does.
vi.mock('../../server/handler.js', () => ({
  advanceEpoch: vi.fn(() => 1),
  getEpoch: vi.fn(() => 1),
}));

import { call, upload } from '../../google/client.js';
import { loadManifest, generateHandler, generateSchema } from '../../factory/generator.js';
import { patches } from '../../factory/patches.js';
import { configurePolicies, draftOnlyEmail, readOnly } from '../../factory/safety.js';
import { handleQueue } from '../../server/queue.js';
import { requestFor, queryOf } from '../support/request.js';

const mockCall = call as MockedFunction<typeof call>;
const mockUpload = upload as MockedFunction<typeof upload>;

const manifest = loadManifest();
const gmail = () => generateHandler(manifest.services.gmail, patches.gmail);

/** The message being replied to or forwarded — fetched to build headers and quote it. */
const original = {
  id: 'msg-1',
  threadId: 'thread-1',
  payload: {
    mimeType: 'text/plain',
    headers: [
      { name: 'Message-ID', value: '<orig@mail.test>' },
      { name: 'Subject', value: 'Budget' },
      { name: 'From', value: 'alice@t.com' },
      { name: 'To', value: 'u@t.com, bob@t.com' },
      { name: 'Date', value: 'Mon, 10 Mar 2026 10:00:00 -0500' },
    ],
    body: { data: Buffer.from('original body', 'utf-8').toString('base64url') },
  },
};

const args: Record<string, Record<string, unknown>> = {
  send: { operation: 'send', email: 'u@t.com', to: 'bob@t.com', subject: 'hi', body: 'hello' },
  reply: { operation: 'reply', email: 'u@t.com', messageId: 'msg-1', body: 'thanks' },
  replyAll: { operation: 'replyAll', email: 'u@t.com', messageId: 'msg-1', body: 'thanks all' },
  forward: { operation: 'forward', email: 'u@t.com', messageId: 'msg-1', to: 'carol@t.com', body: 'fyi' },
};

/** The [resource, metadata] of the single upload the handler made. */
function delivered(): [string, Record<string, unknown>] {
  expect(mockUpload).toHaveBeenCalledTimes(1);
  const [, resource, , opts] = mockUpload.mock.calls[0];
  return [resource as string, (opts as { metadata: Record<string, unknown> }).metadata];
}

beforeEach(() => {
  mockCall.mockReset();
  mockUpload.mockReset();
  mockCall.mockResolvedValue(original);
  mockUpload.mockResolvedValue({ id: 'draft-1', message: { id: 'm-2', threadId: 'thread-1' } });
});

describe('draft-only-email lets drafts through and nothing else (#214)', () => {
  beforeEach(() => configurePolicies([draftOnlyEmail]));
  afterEach(() => configurePolicies([]));

  it.each(['send', 'reply', 'replyAll', 'forward'])('%s with draft saves a draft and never sends', async (op) => {
    for (const draft of [true, 'true']) {
      mockUpload.mockClear();
      const result = await gmail()({ ...args[op], draft });

      expect(result.refs?.blocked, `${op} draft=${JSON.stringify(draft)}`).toBeUndefined();
      const [resource, metadata] = delivered();
      expect(resource).toBe('users.drafts.create');
      expect(result.refs).toMatchObject({ draftId: 'draft-1', isDraft: true });
      // Replies and forwards stay in the conversation they answer.
      if (op !== 'send') expect(metadata).toEqual({ message: { threadId: 'thread-1' } });
    }
  });

  it.each(['send', 'reply', 'replyAll', 'forward'])('%s that would send is refused before Google is called', async (op) => {
    for (const extra of [{}, { draft: false }, { draft: 'false' }, { draft: 1 }]) {
      const result = await gmail()({ ...args[op], ...extra });

      expect(result.refs?.blocked, `${op} ${JSON.stringify(extra)}`).toBe(true);
      expect(result.text).toContain('draft: true');
    }
    expect(mockCall).not.toHaveBeenCalled();
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('a draft flag that arrives as a $N reference in a queue still saves a draft', async () => {
    // Queue references stringify: a boolean true in an earlier result becomes 'true'.
    const handlers = {
      flag: async () => ({ text: 'flag', refs: { yes: true, no: false } }),
      manage_email: gmail(),
    };

    const ok = await handleQueue({
      operations: [
        { tool: 'flag', args: {} },
        { tool: 'manage_email', args: { ...args.reply, draft: '$0.yes' } },
      ],
    }, handlers, 1);
    expect(ok.text).not.toMatch(/blocked/i);
    expect(delivered()[0]).toBe('users.drafts.create');

    mockUpload.mockClear();
    const refused = await handleQueue({
      operations: [
        { tool: 'flag', args: {} },
        { tool: 'manage_email', args: { ...args.reply, draft: '$0.no' } },
      ],
    }, handlers, 1);
    expect(refused.text).toMatch(/blocked/i);
    expect(mockUpload).not.toHaveBeenCalled();
  });
});

describe('forward reports a draft as a draft', () => {
  it('says the forward was saved, not sent, when draft is set', async () => {
    const result = await gmail()({ ...args.forward, draft: true });

    expect(result.text).toContain('Draft forward to carol@t.com saved');
    expect(result.text).not.toContain('forwarded');
    expect(result.refs).toEqual({ id: 'draft-1', draftId: 'draft-1', messageId: 'msg-1', to: 'carol@t.com', isDraft: true });
  });

  it('keeps the live forward response unchanged', async () => {
    mockUpload.mockResolvedValue({ id: 'sent-1', threadId: 'thread-1' });
    const result = await gmail()(args.forward);

    expect(delivered()[0]).toBe('users.messages.send');
    expect(result.text).toContain('Message forwarded to carol@t.com');
    expect(result.refs).toEqual({ id: 'sent-1', threadId: 'thread-1', messageId: 'msg-1', to: 'carol@t.com' });
  });

  it('declares draft on forward, so the schema advertises forward drafts', () => {
    expect(manifest.services.gmail.operations.forward.params?.draft?.type).toBe('boolean');
    const properties = generateSchema(manifest.services.gmail).inputSchema.properties as Record<string, { type: string }>;
    expect(properties.draft.type).toBe('boolean');
  });
});

// #230 made Calendar email guests (sendUpdates, default 'all') and let Drive email the
// person a file is shared with (notify). Under draft-only-email neither may send: an
// unstated sendUpdates becomes 'none' and the response says so, an explicit send is
// refused before Google is called, and so is a share with notify: true.
describe('draft-only-email keeps Calendar and Drive from emailing anyone', () => {
  const calendar = () => generateHandler(manifest.services.calendar, patches.calendar);
  const drive = () => generateHandler(manifest.services.drive, patches.drive);
  const at = (i: number) => mockCall.mock.calls[i] as unknown as [string, string, Record<string, unknown>];
  const sentUpdates = async (i: number) => {
    const [service, resource, params] = at(i);
    return queryOf(await requestFor(service, resource, params)).sendUpdates;
  };

  const writes: Record<string, Record<string, unknown>> = {
    create: { operation: 'create', email: 'u@t.com', summary: 'Review', start: 'X', end: 'Y', attendees: 'a@t.com' },
    quickAdd: { operation: 'quickAdd', email: 'u@t.com', text: 'Lunch with a@t.com tomorrow at noon' },
    update: { operation: 'update', email: 'u@t.com', eventId: 'evt-1', summary: 'Moved' },
    delete: { operation: 'delete', email: 'u@t.com', eventId: 'evt-1' },
  };
  const resources: Record<string, string> = {
    create: 'events.insert', quickAdd: 'events.quickAdd', update: 'events.patch', delete: 'events.delete',
  };

  beforeEach(() => {
    configurePolicies([draftOnlyEmail]);
    mockCall.mockResolvedValue({ id: 'evt-1', summary: 'Review' });
  });
  afterEach(() => configurePolicies([]));

  it.each(Object.keys(writes))('%s without sendUpdates emails no guest, and says why', async (op) => {
    const result = await calendar()(writes[op]);

    expect(result.refs?.blocked).toBeUndefined();
    expect(at(0)[1]).toBe(resources[op]);
    expect(await sentUpdates(0)).toBe('none');
    expect(result.text).toContain('Guests were not emailed');
    expect(result.text).toContain('draft-only-email');
  });

  it.each(Object.keys(writes))('%s with an explicit send is refused before Google is called', async (op) => {
    for (const sendUpdates of ['all', 'externalOnly']) {
      const result = await calendar()({ ...writes[op], sendUpdates });

      expect(result.refs?.blocked, `${op} ${sendUpdates}`).toBe(true);
      expect(result.text).toContain(`sendUpdates: '${sendUpdates}'`);
      expect(result.text).toContain("sendUpdates: 'none'");
    }
    expect(mockCall).not.toHaveBeenCalled();
  });

  it('honours an explicit sendUpdates: none without comment', async () => {
    const result = await calendar()({ ...writes.update, sendUpdates: 'none' });

    expect(await sentUpdates(0)).toBe('none');
    expect(result.text).not.toContain('draft-only-email');
  });

  it('creates an event with no guests quietly: there was nobody to email', async () => {
    const { attendees: _a, ...noGuests } = writes.create;
    const result = await calendar()(noGuests);

    expect(await sentUpdates(0)).toBe('none');
    expect(result.text).not.toContain('emailed');
  });

  it('removing a Meet link (the full events.update) emails no guest', async () => {
    mockCall
      .mockResolvedValueOnce({ id: 'evt-1', summary: 'Standup', hangoutLink: 'https://meet.google.com/abc' })
      .mockResolvedValueOnce({ id: 'evt-1', summary: 'Standup' });

    const result = await calendar()({ operation: 'update', email: 'u@t.com', eventId: 'evt-1', meet: false });

    expect(at(1)[1]).toBe('events.update');
    expect(await sentUpdates(1)).toBe('none');
    expect(result.text).toContain('Guests were not emailed');
  });

  it('still refuses a write read-only forbids, whichever policy comes first', async () => {
    for (const policies of [[draftOnlyEmail, readOnly], [readOnly, draftOnlyEmail]]) {
      configurePolicies(policies);
      const result = await calendar()(writes.update);
      expect(result.refs?.blocked, policies.map((p) => p.name).join(',')).toBe(true);
    }
    expect(mockCall).not.toHaveBeenCalled();
  });

  it('refuses a share with notify: true before Google is called', async () => {
    for (const notify of [true, 'true']) {
      const result = await drive()({ operation: 'share', email: 'u@t.com', fileId: 'f-1', shareEmail: 'bob@t.com', notify });

      expect(result.refs?.blocked, `notify=${JSON.stringify(notify)}`).toBe(true);
      expect(result.text).toContain('notify: true');
      expect(result.text).toContain('notify: false');
    }
    expect(mockCall).not.toHaveBeenCalled();
  });

  it('shares quietly, as before, when notify is left out or false', async () => {
    for (const extra of [{}, { notify: false }]) {
      mockCall.mockClear();
      const result = await drive()({ operation: 'share', email: 'u@t.com', fileId: 'f-1', shareEmail: 'bob@t.com', ...extra });

      expect(result.refs?.blocked, JSON.stringify(extra)).toBeUndefined();
      expect(at(0)[2].sendNotificationEmail).toBe(false);
      expect(result.text).not.toContain('emailed');
    }
  });
});

describe('without draft-only-email, Calendar emails guests as #230 made it', () => {
  const calendar = () => generateHandler(manifest.services.calendar, patches.calendar);

  beforeEach(() => mockCall.mockResolvedValue({ id: 'evt-1', summary: 'Review' }));

  it.each([
    ['create', { summary: 'Review', start: 'X', end: 'Y', attendees: 'a@t.com' }, 'events.insert'],
    ['quickAdd', { text: 'Lunch with a@t.com tomorrow at noon' }, 'events.quickAdd'],
    ['update', { eventId: 'evt-1', summary: 'Moved' }, 'events.patch'],
    ['delete', { eventId: 'evt-1' }, 'events.delete'],
  ] as const)('%s defaults to sendUpdates: all and adds no policy note', async (operation, extra, resource) => {
    const result = await calendar()({ operation, email: 'u@t.com', ...extra });

    const [service, method, params] = mockCall.mock.calls[0] as unknown as [string, string, Record<string, unknown>];
    expect(method).toBe(resource);
    expect(queryOf(await requestFor(service, method, params)).sendUpdates).toBe('all');
    expect(result.text).not.toContain('draft-only-email');
  });
});
