import { beforeEach, describe, expect, it, vi } from 'vitest';

// The tracker's three probes (unread, today, next event) are RESOURCE calls, so
// they go through the client we own (ADR-103). A mocked `call()` returns raw
// Google JSON: no { success, data, stderr } envelope.
vi.mock('../../../google/client.js');
import { mockCall } from '../handlers/__mocks__/client.js';
import { REFRESH_EPOCH_INTERVAL, SessionTracker } from '../../../server/session/tracker.js';

// The counts come from two DIFFERENT Google calls, and these helpers name which:
//   unread -> users.labels.get(INBOX).messagesUnread   — exact, maintained by Gmail
//   today  -> users.messages.list, COUNTING the ids it returns
//
// They used to be read from `resultSizeEstimate`, which is an estimate in name and in
// fact: on a real mailbox it returned 201 for both `is:unread` (135,824) and
// `after:<today>` (30). These mocks asserted that behaviour, so the tests passed while
// the counts were meaningless and the "new since session start" delta was always zero.
const unread = (n: number) => ({ id: 'INBOX', messagesTotal: n * 2, messagesUnread: n });
const today = (n: number) => ({ messages: Array.from({ length: n }, (_, i) => ({ id: `m${i}` })) });

describe('SessionTracker', () => {
  let tracker: SessionTracker;

  beforeEach(() => {
    vi.resetAllMocks();
    tracker = new SessionTracker();
  });

  describe('ensureBaseline', () => {
    it('captures baseline counts on first call', async () => {
      mockCall
        .mockResolvedValueOnce(unread(5))   // unread
        .mockResolvedValueOnce(today(12))  // today
        .mockResolvedValueOnce({                                           // calendar
          items: [{ summary: 'Standup', start: { dateTime: '2026-03-31T10:00:00Z' } }],
        });

      await tracker.ensureBaseline('user@test.com', 1);

      const ctx = tracker.getContext('user@test.com');
      expect(ctx).toBeDefined();
      expect(ctx!.baselineUnreadCount).toBe(5);
      expect(ctx!.currentUnreadCount).toBe(5);
      expect(ctx!.baselineTodayEmailCount).toBe(12);
      expect(ctx!.currentTodayEmailCount).toBe(12);
      expect(ctx!.nextEvent).toEqual({ summary: 'Standup', startTime: '2026-03-31T10:00:00Z' });
      expect(ctx!.initialized).toBe(true);
    });

    it('is idempotent — second call does not re-execute', async () => {
      mockCall
        .mockResolvedValueOnce(unread(5))
        .mockResolvedValueOnce(today(12))
        .mockResolvedValueOnce({ items: [] });

      await tracker.ensureBaseline('user@test.com', 1);
      const callCount = mockCall.mock.calls.length;

      await tracker.ensureBaseline('user@test.com', 2);
      expect(mockCall.mock.calls.length).toBe(callCount);
    });

    it('records a count whose read failed as unknown, not 0, and reads it again after the interval', async () => {
      mockCall
        .mockResolvedValueOnce(unread(5))                       // unread ok
        .mockRejectedValueOnce(new Error('quota exceeded'))     // today fails
        .mockResolvedValueOnce({ items: [] });                  // calendar ok

      await tracker.ensureBaseline('user@test.com', 1);

      const ctx = tracker.getContext('user@test.com')!;
      expect(ctx.baselineUnreadCount).toBe(5);
      expect(ctx.baselineTodayEmailCount).toBeNull();
      expect(ctx.currentTodayEmailCount).toBeNull();
      expect(ctx.nextEvent).toBeNull(); // read, and no event is left today

      // Only the missing count is read again; the unread baseline is kept.
      mockCall.mockResolvedValueOnce(today(12));
      await tracker.ensureBaseline('user@test.com', 1 + REFRESH_EPOCH_INTERVAL);

      expect(mockCall.mock.calls.slice(3).map(c => c[1])).toEqual(['users.messages.list']);
      expect(ctx.baselineUnreadCount).toBe(5);
      expect(ctx.baselineTodayEmailCount).toBe(12);
      expect(ctx.currentTodayEmailCount).toBe(12);
    });

    it('holds no counts when every baseline read fails, and captures them after the interval', async () => {
      mockCall.mockRejectedValue(new Error('No stored credential for user@test.com'));

      await tracker.ensureBaseline('user@test.com', 1);

      const failed = tracker.getContext('user@test.com');
      expect(failed?.baselineUnreadCount).not.toBe(0);
      expect(failed?.currentUnreadCount).not.toBe(0);
      expect(failed?.baselineTodayEmailCount).not.toBe(0);

      mockCall.mockReset();
      mockCall
        .mockResolvedValueOnce(unread(80000))
        .mockResolvedValueOnce(today(30))
        .mockResolvedValueOnce({ items: [] });
      await tracker.ensureBaseline('user@test.com', 1 + REFRESH_EPOCH_INTERVAL);

      const ctx = tracker.getContext('user@test.com')!;
      expect(ctx.baselineUnreadCount).toBe(80000);
      expect(ctx.currentUnreadCount).toBe(80000);
      expect(ctx.baselineTodayEmailCount).toBe(30);
      expect(ctx.currentTodayEmailCount).toBe(30);
    });

    it('records a read that returns 0 as 0, and does not read it again', async () => {
      mockCall
        .mockResolvedValueOnce(unread(0))
        .mockResolvedValueOnce(today(0))
        .mockResolvedValueOnce({ items: [] });

      await tracker.ensureBaseline('user@test.com', 1);
      await tracker.ensureBaseline('user@test.com', 2);

      const ctx = tracker.getContext('user@test.com')!;
      expect(ctx.baselineUnreadCount).toBe(0);
      expect(ctx.currentUnreadCount).toBe(0);
      expect(ctx.baselineTodayEmailCount).toBe(0);
      expect(mockCall).toHaveBeenCalledTimes(3);
    });

    // An account that cannot read Gmail (authorized for calendar only, or read-only
    // without the Gmail scope) fails both count reads every time. Reading them again on
    // every tool call spent two Google calls per call for the whole session.
    it.each([
      ['the calendar read succeeds', true],
      ['every read fails', false],
    ])('reads counts that always fail at most once per refresh interval when %s', async (_label, calendarOk) => {
      mockCall.mockImplementation(async (_service, method) => {
        if (method === 'events.list' && calendarOk) return { items: [] };
        throw new Error('Request had insufficient authentication scopes.');
      });

      // Three intervals of tool calls, driven as the dispatcher drives them.
      const calls = 3 * REFRESH_EPOCH_INTERVAL;
      for (let epoch = 1; epoch <= calls; epoch++) {
        await tracker.ensureBaseline('cal@test.com', epoch);
        tracker.refresh('cal@test.com', epoch);
        const ctx = tracker.getContext('cal@test.com');
        expect(ctx?.baselineUnreadCount ?? null).toBeNull();
        expect(ctx?.currentUnreadCount ?? null).toBeNull();
        expect(ctx?.baselineTodayEmailCount ?? null).toBeNull();
        expect(ctx?.currentTodayEmailCount ?? null).toBeNull();
      }
      await new Promise(r => setTimeout(r, 0));

      const reads = (method: string) => mockCall.mock.calls.filter(c => c[1] === method).length;
      expect(reads('users.labels.get')).toBe(3);
      expect(reads('users.messages.list')).toBe(3);
    });

    it('reads a count that failed again once the interval passes, and then keeps it', async () => {
      mockCall
        .mockRejectedValueOnce(new Error('backendError'))  // unread fails
        .mockRejectedValueOnce(new Error('backendError'))  // today fails
        .mockResolvedValueOnce({ items: [] });             // calendar ok
      await tracker.ensureBaseline('user@test.com', 1);
      expect(mockCall).toHaveBeenCalledTimes(3);

      // Within the interval the failed counts are not read again, and stay unknown.
      for (let epoch = 2; epoch < 1 + REFRESH_EPOCH_INTERVAL; epoch++) {
        await tracker.ensureBaseline('user@test.com', epoch);
        tracker.refresh('user@test.com', epoch);
      }
      expect(mockCall).toHaveBeenCalledTimes(3);
      expect(tracker.getContext('user@test.com')!.baselineUnreadCount).toBeNull();
      expect(tracker.getContext('user@test.com')!.currentTodayEmailCount).toBeNull();

      mockCall
        .mockResolvedValueOnce(unread(80000))
        .mockResolvedValueOnce(today(30));
      await tracker.ensureBaseline('user@test.com', 1 + REFRESH_EPOCH_INTERVAL);
      tracker.refresh('user@test.com', 1 + REFRESH_EPOCH_INTERVAL);
      await new Promise(r => setTimeout(r, 0));

      expect(mockCall.mock.calls.slice(3).map(c => c[1])).toEqual(['users.labels.get', 'users.messages.list']);
      const ctx = tracker.getContext('user@test.com')!;
      expect(ctx.baselineUnreadCount).toBe(80000);
      expect(ctx.currentUnreadCount).toBe(80000);
      expect(ctx.baselineTodayEmailCount).toBe(30);
      expect(ctx.currentTodayEmailCount).toBe(30);

      // Captured: later calls within the next interval read nothing.
      await tracker.ensureBaseline('user@test.com', 2 + REFRESH_EPOCH_INTERVAL);
      tracker.refresh('user@test.com', 2 + REFRESH_EPOCH_INTERVAL);
      expect(mockCall).toHaveBeenCalledTimes(5);
    });

    it('tracks accounts independently', async () => {
      mockCall
        .mockResolvedValueOnce(unread(3))
        .mockResolvedValueOnce(today(8))
        .mockResolvedValueOnce({ items: [] })
        .mockResolvedValueOnce(unread(10))
        .mockResolvedValueOnce(today(20))
        .mockResolvedValueOnce({ items: [] });

      await tracker.ensureBaseline('a@test.com', 1);
      await tracker.ensureBaseline('b@test.com', 2);

      expect(tracker.getContext('a@test.com')!.baselineUnreadCount).toBe(3);
      expect(tracker.getContext('b@test.com')!.baselineUnreadCount).toBe(10);
    });
  });

  describe('refresh', () => {
    it('updates current counts but not baseline', async () => {
      // Baseline
      mockCall
        .mockResolvedValueOnce(unread(5))
        .mockResolvedValueOnce(today(12))
        .mockResolvedValueOnce({ items: [] });

      await tracker.ensureBaseline('user@test.com', 1);

      // Refresh
      mockCall
        .mockResolvedValueOnce(unread(8))
        .mockResolvedValueOnce(today(15))
        .mockResolvedValueOnce({
          items: [{ summary: 'Lunch', start: { dateTime: '2026-03-31T12:00:00Z' } }],
        });

      tracker.refresh('user@test.com', 11); // epoch >= baseline + 10 triggers refresh
      // Wait for fire-and-forget to complete
      await new Promise(r => setTimeout(r, 50));

      const ctx = tracker.getContext('user@test.com')!;
      expect(ctx.baselineUnreadCount).toBe(5);  // unchanged
      expect(ctx.currentUnreadCount).toBe(8);
      expect(ctx.baselineTodayEmailCount).toBe(12); // unchanged
      expect(ctx.currentTodayEmailCount).toBe(15);
      expect(ctx.nextEvent).toEqual({ summary: 'Lunch', startTime: '2026-03-31T12:00:00Z' });
    });

    it('retains previous values on refresh failure', async () => {
      // Baseline
      mockCall
        .mockResolvedValueOnce(unread(5))
        .mockResolvedValueOnce(today(12))
        .mockResolvedValueOnce({ items: [] });

      await tracker.ensureBaseline('user@test.com', 1);

      // Refresh — all fail
      mockCall
        .mockRejectedValueOnce(new Error('network'))
        .mockRejectedValueOnce(new Error('network'))
        .mockRejectedValueOnce(new Error('network'));

      tracker.refresh('user@test.com', 11); // epoch >= baseline + 10 triggers refresh
      await new Promise(r => setTimeout(r, 50));

      const ctx = tracker.getContext('user@test.com')!;
      expect(ctx.currentUnreadCount).toBe(5);  // retained from baseline
      expect(ctx.currentTodayEmailCount).toBe(12);
    });

    it('skips refresh when epoch distance < 10', async () => {
      mockCall
        .mockResolvedValueOnce(unread(5))
        .mockResolvedValueOnce(today(12))
        .mockResolvedValueOnce({ items: [] });

      await tracker.ensureBaseline('user@test.com', 1);
      const callCount = mockCall.mock.calls.length;

      tracker.refresh('user@test.com', 5); // only 4 epochs since baseline
      await new Promise(r => setTimeout(r, 50));

      expect(mockCall.mock.calls.length).toBe(callCount); // no new calls
    });

    it('skips refresh for uninitialized account', () => {
      tracker.refresh('unknown@test.com', 1);
      expect(mockCall).not.toHaveBeenCalled();
    });
  });

  describe('refreshUnreadCount', () => {
    it('refreshes only the inbox count immediately, independent of the epoch gate', async () => {
      mockCall
        .mockResolvedValueOnce(unread(5))
        .mockResolvedValueOnce(today(12))
        .mockResolvedValueOnce({ items: [] });
      await tracker.ensureBaseline('user@test.com', 1);
      const callsBefore = mockCall.mock.calls.length;

      mockCall.mockResolvedValueOnce(unread(4));
      await tracker.refreshUnreadCount('user@test.com');

      expect(mockCall).toHaveBeenCalledTimes(callsBefore + 1);
      expect(mockCall.mock.calls[callsBefore][1]).toBe('users.labels.get');
      expect(tracker.getContext('user@test.com')!.currentUnreadCount).toBe(4);
      expect(tracker.getContext('user@test.com')!.unreadCountStale).toBe(false);
    });

    it('keeps the count marked stale when the immediate read fails', async () => {
      mockCall
        .mockResolvedValueOnce(unread(5))
        .mockResolvedValueOnce(today(12))
        .mockResolvedValueOnce({ items: [] });
      await tracker.ensureBaseline('user@test.com', 1);
      mockCall.mockRejectedValueOnce(new Error('offline synthetic stub'));

      await tracker.refreshUnreadCount('user@test.com');

      expect(tracker.getContext('user@test.com')!.currentUnreadCount).toBe(5);
      expect(tracker.getContext('user@test.com')!.unreadCountStale).toBe(true);
    });

    it('does not let an older periodic read overwrite the post-write count', async () => {
      mockCall
        .mockResolvedValueOnce(unread(5))
        .mockResolvedValueOnce(today(12))
        .mockResolvedValueOnce({ items: [] });
      await tracker.ensureBaseline('user@test.com', 1);

      let resolveOlder!: (value: unknown) => void;
      let labelReads = 0;
      mockCall.mockImplementation(async (_service, method) => {
        if (method === 'users.labels.get') {
          labelReads += 1;
          if (labelReads === 1) return new Promise<unknown>((resolve) => { resolveOlder = resolve; });
          return unread(4);
        }
        if (method === 'users.messages.list') return today(12);
        return { items: [] };
      });

      const olderRefresh = (tracker as unknown as {
        _doRefresh(email: string, epoch: number): Promise<void>;
      })._doRefresh('user@test.com', 11);
      expect(resolveOlder).toBeTypeOf('function');
      await tracker.refreshUnreadCount('user@test.com');
      resolveOlder(unread(5));
      await olderRefresh;

      expect(tracker.getContext('user@test.com')!.currentUnreadCount).toBe(4);
    });
  });

  describe('getContext', () => {
    it('returns undefined for unknown email', () => {
      expect(tracker.getContext('nobody@test.com')).toBeUndefined();
    });
  });

  describe('reset', () => {
    it('clears all sessions', async () => {
      mockCall
        .mockResolvedValueOnce(unread(5))
        .mockResolvedValueOnce(today(12))
        .mockResolvedValueOnce({ items: [] });

      await tracker.ensureBaseline('user@test.com', 1);
      expect(tracker.getContext('user@test.com')).toBeDefined();

      tracker.reset();
      expect(tracker.getContext('user@test.com')).toBeUndefined();
    });
  });
});
