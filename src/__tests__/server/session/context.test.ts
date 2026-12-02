import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../accounts/registry.js', () => ({
  listAccounts: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../../google/client.js');
import { mockCall } from '../handlers/__mocks__/client.js';
import { sessionContext } from '../../../server/session/context.js';
import { SessionTracker } from '../../../server/session/tracker.js';
import type { AccountSession } from '../../../server/session/tracker.js';

// Create a tracker with pre-set session data (no API calls needed)
function trackerWith(email: string, session: AccountSession): SessionTracker {
  const tracker = new SessionTracker();
  // Use getContext to verify empty, then set via ensureBaseline internals
  // Instead, we'll use a helper that sets state directly for testing
  (tracker as unknown as { sessions: Map<string, AccountSession> }).sessions.set(email, session);
  return tracker;
}

function baseSession(overrides: Partial<AccountSession> = {}): AccountSession {
  return {
    baselineUnreadCount: 10,
    currentUnreadCount: 10,
    baselineTodayEmailCount: 20,
    currentTodayEmailCount: 20,
    nextEvent: null,
    lastRefreshedEpoch: 1,
    unreadCountStale: false,
    initialized: true,
    ...overrides,
  };
}

describe('sessionContext', () => {
  it('returns empty string when email is undefined', async () => {
    const tracker = new SessionTracker();
    expect(await sessionContext('manage_email', undefined, tracker)).toBe('');
  });

  it('returns empty string for unknown account', async () => {
    const tracker = new SessionTracker();
    expect(await sessionContext('manage_email', 'nobody@test.com', tracker)).toBe('');
  });

  it('returns empty string for uninitialized session', async () => {
    const tracker = trackerWith('u@t.com', baseSession({ initialized: false }));
    expect(await sessionContext('manage_email', 'u@t.com', tracker)).toBe('');
  });

  it('shows positive email delta', async () => {
    const tracker = trackerWith('u@t.com', baseSession({
      baselineUnreadCount: 10,
      currentUnreadCount: 13,
      currentTodayEmailCount: 25,
    }));

    const result = await sessionContext('manage_email', 'u@t.com', tracker);
    expect(result).toContain('3 new unread emails since session start');
    expect(result).toContain('13 unread');
    expect(result).toContain('25 today');
  });

  it('shows singular for delta of 1', async () => {
    const tracker = trackerWith('u@t.com', baseSession({
      baselineUnreadCount: 10,
      currentUnreadCount: 11,
    }));

    const result = await sessionContext('manage_email', 'u@t.com', tracker);
    expect(result).toContain('1 new unread email since session start');
  });

  it('shows negative delta (user read emails)', async () => {
    const tracker = trackerWith('u@t.com', baseSession({
      baselineUnreadCount: 10,
      currentUnreadCount: 8,
    }));

    const result = await sessionContext('manage_email', 'u@t.com', tracker);
    expect(result).toContain('2 fewer unread since session start');
  });

  it('shows zero delta', async () => {
    const tracker = trackerWith('u@t.com', baseSession());

    const result = await sessionContext('manage_email', 'u@t.com', tracker);
    expect(result).toContain('No new unread emails since session start');
  });

  it('omits the unread count when a recent write could not be reconciled', async () => {
    const tracker = trackerWith('u@t.com', baseSession({
      currentUnreadCount: 8,
      unreadCountStale: true,
    }));

    const result = await sessionContext('manage_email', 'u@t.com', tracker);
    expect(result).toContain('no unread delta is shown');
    expect(result).not.toContain('8 unread');
    expect(result).not.toContain('fewer unread since session start');
  });

  it('says the unread count is unavailable when its read failed, never 0 unread', async () => {
    mockCall.mockReset();
    mockCall.mockRejectedValueOnce(new Error('No stored credential for u@t.com'))  // unread
      .mockRejectedValueOnce(new Error('No stored credential for u@t.com'))        // today
      .mockResolvedValueOnce({ items: [] });                                        // calendar
    const tracker = new SessionTracker();
    await tracker.ensureBaseline('u@t.com', 1);

    const result = await sessionContext('manage_email', 'u@t.com', tracker);

    expect(result).toContain('Inbox unread count is unavailable; no unread delta is shown.');
    expect(result).not.toMatch(/\b0 unread\b/);
    expect(result).not.toMatch(/\b0 today\b/);
    expect(result).not.toContain('since session start');
  });

  it('shows no context at all when every read failed', async () => {
    mockCall.mockReset();
    mockCall.mockRejectedValue(new Error('No stored credential for u@t.com'));
    const tracker = new SessionTracker();
    await tracker.ensureBaseline('u@t.com', 1);

    const result = await sessionContext('manage_email', 'u@t.com', tracker);

    expect(result).not.toMatch(/\b0 unread\b/);
    expect(result).not.toContain('No more events today');
  });

  it('leaves out the today count when only its read failed', async () => {
    mockCall.mockReset();
    mockCall.mockResolvedValueOnce({ id: 'INBOX', messagesUnread: 80000 })
      .mockRejectedValueOnce(new Error('quota exceeded'))
      .mockResolvedValueOnce({ items: [] });
    const tracker = new SessionTracker();
    await tracker.ensureBaseline('u@t.com', 1);

    const result = await sessionContext('manage_email', 'u@t.com', tracker);

    expect(result).toContain('No new unread emails since session start (80000 unread)');
    expect(result).not.toContain('today)');
  });

  it('shows 0 unread when Google answers 0', async () => {
    mockCall.mockReset();
    mockCall.mockResolvedValueOnce({ id: 'INBOX', messagesUnread: 0 })
      .mockResolvedValueOnce({ messages: [] })
      .mockResolvedValueOnce({ items: [] });
    const tracker = new SessionTracker();
    await tracker.ensureBaseline('u@t.com', 1);

    const result = await sessionContext('manage_email', 'u@t.com', tracker);

    expect(result).toContain('No new unread emails since session start (0 unread, 0 today)');
    expect(result).toContain('No more events today');
  });

  it('says nothing about the next event when the calendar read failed', async () => {
    const tracker = trackerWith('u@t.com', baseSession({ nextEvent: undefined }));

    const result = await sessionContext('manage_email', 'u@t.com', tracker);

    expect(result).not.toContain('No more events today');
    expect(result).not.toContain('Next:');
  });

  it('shows next event with relative time', async () => {
    const inThirty = new Date(Date.now() + 30 * 60_000).toISOString();
    const tracker = trackerWith('u@t.com', baseSession({
      nextEvent: { summary: 'Standup', startTime: inThirty },
    }));

    const result = await sessionContext('manage_email', 'u@t.com', tracker);
    expect(result).toContain('Next: "Standup" in 30 min');
  });

  it('shows next event with absolute time when >2h away', async () => {
    const inFive = new Date(Date.now() + 5 * 60 * 60_000).toISOString();
    const tracker = trackerWith('u@t.com', baseSession({
      nextEvent: { summary: 'Lunch', startTime: inFive },
    }));

    const result = await sessionContext('manage_email', 'u@t.com', tracker);
    expect(result).toContain('Next: "Lunch" at');
    expect(result).toMatch(/at \d{1,2}:\d{2}\s*(AM|PM)/);
  });

  it('shows "no more events" when nextEvent is null', async () => {
    const tracker = trackerWith('u@t.com', baseSession({ nextEvent: null }));

    const result = await sessionContext('manage_email', 'u@t.com', tracker);
    expect(result).toContain('No more events today');
  });

  it('includes section header with email', async () => {
    const tracker = trackerWith('user@example.com', baseSession());

    const result = await sessionContext('manage_email', 'user@example.com', tracker);
    expect(result).toContain('**Session context** (user@example.com):');
  });

  it('starts with separator', async () => {
    const tracker = trackerWith('u@t.com', baseSession());

    const result = await sessionContext('manage_email', 'u@t.com', tracker);
    expect(result).toMatch(/^\n\n---\n/);
  });
});
