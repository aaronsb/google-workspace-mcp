import { beforeEach, describe, expect, it, vi, type MockedFunction, type Mock } from 'vitest';

import { handleToolCall } from '../../server/handler.js';
import type { HandlerResponse } from '../../server/handler.js';
import { listAccounts } from '../../accounts/registry.js';
import { readCredential } from '../../accounts/credentials.js';

// ONE seam (ADR-103): every factory-generated operation — gmail triage, calendar
// list, drive search — reaches Google through the client we own. Nothing shells
// out, so there is no executor to mock.
vi.mock('../../google/client.js');
// Mock accounts handler — still hand-coded
vi.mock('../../server/handlers/accounts.js');
// Mock queue handler — still hand-coded
vi.mock('../../server/queue.js');
vi.mock('../../server/batch.js');
vi.mock('../../accounts/registry.js', () => ({
  listAccounts: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../accounts/credentials.js', () => ({
  readCredential: vi.fn().mockResolvedValue({ scopes: [] }),
}));

import { call } from '../../google/client.js';
import { handleAccounts } from '../../server/handlers/accounts.js';
import { handleQueue } from '../../server/queue.js';
import { handleBatch } from '../../server/batch.js';

const mockListAccounts = listAccounts as MockedFunction<typeof listAccounts>;
const mockReadCredential = readCredential as MockedFunction<typeof readCredential>;
const mockCall = call as MockedFunction<typeof call>;
const mockAccounts = handleAccounts as MockedFunction<typeof handleAccounts>;
const mockQueue = handleQueue as MockedFunction<typeof handleQueue>;
const mockBatch = handleBatch as MockedFunction<typeof handleBatch>;

const stubResponse: HandlerResponse = { text: 'ok', refs: {} };

describe('handleToolCall', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockListAccounts.mockResolvedValue([]);
    mockReadCredential.mockResolvedValue({ scopes: [] } as never);
  });

  it('routes manage_accounts to handleAccounts', async () => {
    mockAccounts.mockResolvedValue(stubResponse);
    const params = { operation: 'list' };

    await handleToolCall('manage_accounts', params);

    expect(mockAccounts).toHaveBeenCalledWith(params);
    expect(mockCall).not.toHaveBeenCalled();
  });

  it('reads no workspace data for an account named by manage_accounts', async () => {
    // authenticate names an account before its credential exists; a baseline read then
    // fails, and the tracker used to keep the failure as 0 unread for the session.
    mockAccounts.mockResolvedValue({ text: 'ok', refs: {} });

    const result = await handleToolCall('manage_accounts', {
      operation: 'authenticate', email: 'not-yet-authenticated@example.invalid',
    });

    expect(mockCall).not.toHaveBeenCalled();
    expect(result.text).not.toContain('Session context');
  });

  it('hands the queue every tool, itself included, and deepens on nesting', async () => {
    // The queue's own tests build their nesting helper by hand, so they pass whether or
    // not handler.ts actually wires one up. This is the only place the production wiring
    // is pinned: without it, `queue_operations` inside a queue answers "Unknown tool" for
    // a tool the server advertises.
    mockQueue.mockResolvedValue(stubResponse);

    await handleToolCall('bulk_operations', { operations: [] });

    const [, handlers, depth] = mockQueue.mock.calls[0];
    expect(depth).toBe(1);
    expect(Object.keys(handlers)).toEqual(expect.arrayContaining([
      'bulk_operations', 'queue_operations', 'manage_contacts', 'manage_email', 'manage_accounts',
    ]));

    // The nested handler must recurse one level deeper, or the bound never bites.
    await handlers.bulk_operations({ operations: [] });
    expect(mockQueue.mock.calls[1][2]).toBe(2);
  });

  it('routes the queue_operations alias to the same handler (ADR-308)', async () => {
    // Advertising the old name is not enough — it has to dispatch. A schema-only alias
    // would list in tools/list and then answer "Unknown tool" when called.
    mockQueue.mockResolvedValue(stubResponse);

    await handleToolCall('queue_operations', { operations: [] });

    expect(mockQueue).toHaveBeenCalledTimes(1);
    expect(mockQueue.mock.calls[0][2]).toBe(1);
  });

  it('lets the old name nest too, so an agent that learned it is not broken one level down', async () => {
    mockQueue.mockResolvedValue(stubResponse);

    await handleToolCall('bulk_operations', { operations: [] });
    const [, handlers] = mockQueue.mock.calls[0];

    await handlers.queue_operations({ operations: [] });
    expect(mockQueue.mock.calls[1][2]).toBe(2);
  });

  it('routes manage_email to factory-generated handler', async () => {
    // triage is a resource op: users.messages.list with an unread-inbox query.
    mockCall.mockResolvedValue({ messages: [] });
    const params = { operation: 'triage', email: 'u@t.com' };

    const result = await handleToolCall('manage_email', params);

    expect(mockCall).toHaveBeenCalledWith(
      'gmail',
      'users.messages.list',
      expect.objectContaining({ userId: 'me', q: 'is:unread in:inbox' }),
      expect.objectContaining({ account: 'u@t.com' }),
    );
    expect(result).toHaveProperty('text');
    expect(result).toHaveProperty('refs');
  });

  it('refreshes the inbox count before rendering context after a label write', async () => {
    const email = 'unread-write@example.invalid';
    mockCall
      .mockResolvedValueOnce({ messagesUnread: 5 })
      .mockResolvedValueOnce({ messages: [] })
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ labelIds: ['INBOX'] })
      .mockResolvedValueOnce({ messagesUnread: 4 });

    const result = await handleToolCall('manage_email', {
      operation: 'modify', email, messageId: 'synthetic-message', removeLabelIds: 'UNREAD',
    });

    expect(mockCall.mock.calls.map((call) => call[1])).toEqual([
      'users.labels.get', 'users.messages.list', 'events.list',
      'users.messages.modify', 'users.labels.get',
    ]);
    expect(result.text).toContain('1 fewer unread since session start (4 unread');
  });

  it('captures a baseline and refreshes after a batch label write', async () => {
    const email = 'batch-unread@example.invalid';
    mockBatch.mockResolvedValue({ text: 'ok', refs: {} });
    mockCall
      .mockResolvedValueOnce({ messagesUnread: 3 })
      .mockResolvedValueOnce({ messages: [] })
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ messagesUnread: 2 });
    const params = {
      mode: 'batch', tool: 'manage_email', operation: 'modify', email,
      removeLabelIds: 'INBOX', items: ['synthetic-message'],
    };

    const result = await handleToolCall('bulk_operations', params);

    expect(mockBatch).toHaveBeenCalledWith(params);
    expect(mockCall.mock.calls.map((call) => call[1])).toEqual([
      'users.labels.get', 'users.messages.list', 'events.list', 'users.labels.get',
    ]);
    expect(result.text).toContain('1 fewer unread since session start (2 unread');
  });

  it('refreshes affected accounts after queued label writes', async () => {
    const email = 'queued-unread@example.invalid';
    // Fresh object: the handler appends session context to the response text in place.
    mockQueue.mockResolvedValue({ text: 'ok', refs: {} });
    mockCall
      .mockResolvedValueOnce({ messagesUnread: 8 })
      .mockResolvedValueOnce({ messages: [] })
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ messagesUnread: 7 });
    const params = {
      operations: [{
        tool: 'manage_email',
        args: { operation: 'modify', email, messageId: 'synthetic-message', removeLabelIds: 'UNREAD' },
      }],
    };

    const result = await handleToolCall('bulk_operations', params);

    expect(mockCall.mock.calls.map((call) => call[1])).toEqual([
      'users.labels.get', 'users.messages.list', 'events.list', 'users.labels.get',
    ]);
    expect(result.text).toContain('1 fewer unread since session start (7 unread');
    expect(result.text.split('Session context')).toHaveLength(2);
  });

  it('reads no workspace data for an account named by a queued manage_accounts operation', async () => {
    mockQueue.mockResolvedValue({ text: 'ok', refs: {} });

    const result = await handleToolCall('bulk_operations', {
      operations: [{
        tool: 'manage_accounts',
        args: { operation: 'authenticate', email: 'queued-auth@example.invalid' },
      }],
    });

    expect(mockCall).not.toHaveBeenCalled();
    expect(result.text).not.toContain('Session context');
  });

  it('routes manage_calendar to factory-generated handler', async () => {
    // `list` is a resource op — it reaches Google through the client.
    mockCall.mockResolvedValue({ items: [] });
    const params = { operation: 'list', email: 'u@t.com' };

    const result = await handleToolCall('manage_calendar', params);

    expect(mockCall).toHaveBeenCalledWith(
      'calendar',
      'events.list',
      expect.any(Object),
      expect.objectContaining({ account: 'u@t.com' }),
    );
    expect(result).toHaveProperty('text');
  });

  it('routes manage_drive to factory-generated handler', async () => {
    mockCall.mockResolvedValue({ files: [] });
    const params = { operation: 'search', email: 'u@t.com' };

    const result = await handleToolCall('manage_drive', params);

    expect(mockCall).toHaveBeenCalledWith(
      'drive',
      'files.list',
      expect.any(Object),
      expect.objectContaining({ account: 'u@t.com' }),
    );
    expect(result).toHaveProperty('text');
  });

  it('routes queue_operations to handleQueue with domain handlers', async () => {
    mockQueue.mockResolvedValue(stubResponse);
    const params = { operations: [{ tool: 'manage_email', args: {} }] };

    await handleToolCall('queue_operations', params);

    expect(mockQueue).toHaveBeenCalledWith(params, expect.objectContaining({
      manage_accounts: expect.any(Function),
      manage_email: expect.any(Function),
      manage_calendar: expect.any(Function),
      manage_drive: expect.any(Function),
    }), 1);   // depth: a top-level queue starts at 1
  });

  it('throws on unknown tool name', async () => {
    await expect(handleToolCall('nonexistent', {})).rejects.toThrow('Unknown tool: nonexistent');
  });

  it('propagates Google API errors through factory handler', async () => {
    mockCall.mockRejectedValue(new Error('API failure'));

    await expect(
      handleToolCall('manage_email', { operation: 'triage', email: 'u@t.com' }),
    ).rejects.toThrow('API failure');
  });

  it('returns HandlerResponse with text and refs from factory handler', async () => {
    // Real Gmail shape: messages.list hands back bare IDs, and the gmail patch's
    // afterExecute hydrates each one via messages.get.
    mockCall.mockResolvedValueOnce({ messages: [{ id: 'msg-1' }] });
    mockCall.mockResolvedValueOnce({
      id: 'msg-1', threadId: 't1', snippet: 'test',
      payload: { headers: [
        { name: 'From', value: 'alice@t.com' },
        { name: 'Subject', value: 'test' },
        { name: 'Date', value: '2024-01-01' },
      ]},
    });

    const result = await handleToolCall('manage_email', { operation: 'triage', email: 'u@t.com' });

    expect(result.text).toContain('msg-1');
    expect(result.text).toContain('alice@t.com');
    expect(result.refs).toHaveProperty('count', 1);
  });
});
