/**
 * Session tracker — per-account in-memory state for ambient context.
 *
 * Captures baseline workspace counters on first use per account,
 * refreshes periodically via fire-and-forget, and exposes current
 * deltas for context injection. A counter Google did not return is
 * held as unknown, never as zero.
 *
 * Google is polled on a cadence of epoch distance: a refresh, or a
 * retry of a baseline count that could not be read, runs only when at
 * least REFRESH_EPOCH_INTERVAL tool calls have elapsed since the last
 * one for the account, keeping API usage bounded.
 */

import { call } from '../../google/client.js';

/** Minimum epoch distance between polls per account: refreshes, and baseline retries. */
export const REFRESH_EPOCH_INTERVAL = 10;

export interface NextEvent {
  summary: string;
  startTime: string;
}

/**
 * What the tracker holds for one account. A count is `null` when Google did not answer
 * the read for it: unknown, never zero. A failed read reported as 0 tells the agent the
 * inbox is empty, and once it became the baseline every later delta was measured from it.
 */
export interface AccountSession {
  baselineUnreadCount: number | null;
  currentUnreadCount: number | null;
  baselineTodayEmailCount: number | null;
  currentTodayEmailCount: number | null;
  /** `null` when no event is left today; `undefined` when the calendar read failed. */
  nextEvent: NextEvent | null | undefined;
  lastRefreshedEpoch: number;
  unreadCountStale: boolean;
  initialized: boolean;
}

/** Whether both baseline counts were read. Until they are, ensureBaseline retries them. */
export function baselineCaptured(session: AccountSession): boolean {
  return session.baselineUnreadCount !== null && session.baselineTodayEmailCount !== null;
}

/** Format today's date as YYYY/MM/DD for Gmail search queries. */
function todayQuery(): string {
  const d = new Date();
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}

/** ISO string for end of today (23:59:59 local time). */
function endOfDayISO(): string {
  const d = new Date();
  d.setHours(23, 59, 59, 999);
  return d.toISOString();
}

/**
 * Unread mail in the INBOX — exact, from the label itself.
 *
 * `resultSizeEstimate` is what its name says: an ESTIMATE, and a famously bad one when
 * you ask for a single result. Measured against this mailbox it returned the SAME
 * number, 201, for `is:unread` (truly 135,824) and for `after:<today>` (truly 30). Not
 * an approximation — a constant, unrelated to the question. And because the session
 * baseline and the current reading both came from it, they always agreed, so "no new
 * unread mail since session start" was the only answer this could ever give.
 *
 * `users.labels.get` returns exact counts Gmail already maintains, in one call, no
 * paging. INBOX rather than the UNREAD label: UNREAD counts archived mail too, and
 * nobody means that by "unread".
 */
async function fetchUnreadCount(account: string): Promise<number> {
  const label = await call('gmail', 'users.labels.get', {
    userId: 'me',
    id: 'INBOX',
  }, { account }) as Record<string, unknown>;
  return Number(label.messagesUnread ?? 0);
}

/**
 * Mail that arrived today. There is no label for this, so it has to be counted — but
 * counted, not estimated. One page holds a day's mail for any realistic mailbox.
 */
const TODAY_PAGE = 500;

async function fetchTodayEmailCount(account: string): Promise<number> {
  const data = await call('gmail', 'users.messages.list', {
    userId: 'me',
    q: `after:${todayQuery()}`,
    maxResults: TODAY_PAGE,
  }, { account }) as Record<string, unknown>;
  const messages = (data.messages ?? []) as unknown[];
  // Beyond one page we report the page as a floor. It is a cap, not a lie: the count
  // it feeds is a session-context hint, and the DELTA is what the line is really for.
  return data.nextPageToken ? TODAY_PAGE : messages.length;
}

async function fetchNextEvent(account: string): Promise<NextEvent | null> {
  const data = await call('calendar', 'events.list', {
    calendarId: 'primary',
    timeMin: new Date().toISOString(),
    timeMax: endOfDayISO(),
    maxResults: 1,
    orderBy: 'startTime',
    singleEvents: true,
  }, { account }) as Record<string, unknown>;
  const items = (data.items ?? []) as Array<Record<string, unknown>>;
  if (items.length === 0) return null;

  const event = items[0];
  const start = event.start as Record<string, string> | undefined;
  return {
    summary: String(event.summary ?? '(no title)'),
    startTime: start?.dateTime ?? start?.date ?? '',
  };
}

export class SessionTracker {
  private sessions = new Map<string, AccountSession>();
  private unreadRefreshVersions = new Map<string, number>();
  /** Epoch of the last baseline read per account, kept until the baseline is captured. */
  private baselineAttemptEpochs = new Map<string, number>();

  /**
   * Capture the baseline counts for an account. Blocks until the reads settle.
   *
   * A read that fails leaves its value unknown, and the baseline is not captured until
   * both counts are known. Recording a failure as 0 made the baseline false for the rest
   * of the session, as when an account was read before its credential was stored.
   *
   * The missing values are read again on the refresh cadence, at most once per
   * REFRESH_EPOCH_INTERVAL calls for the account. An account that cannot read Gmail at
   * all (authorized for calendar only, say) fails both counts every time, and retrying
   * on every call spent two Google calls per tool call for the whole session.
   */
  async ensureBaseline(email: string, epoch: number): Promise<void> {
    const existing = this.sessions.get(email);
    if (existing && baselineCaptured(existing)) return;

    const lastAttempt = this.baselineAttemptEpochs.get(email);
    if (lastAttempt !== undefined && epoch - lastAttempt < REFRESH_EPOCH_INTERVAL) return;
    this.baselineAttemptEpochs.set(email, epoch);

    try {
      const [unread, today, nextEvt] = await Promise.allSettled([
        existing?.baselineUnreadCount != null ? Promise.resolve(null) : fetchUnreadCount(email),
        existing?.baselineTodayEmailCount != null ? Promise.resolve(null) : fetchTodayEmailCount(email),
        existing && existing.nextEvent !== undefined ? Promise.resolve(undefined) : fetchNextEvent(email),
      ]);

      // The account was forgotten while these reads ran: keep nothing for it.
      if (existing && this.sessions.get(email) !== existing) return;

      // A concurrent call may have stored the account's state while these reads ran;
      // fill in what it still lacks rather than replace it.
      const session: AccountSession = this.sessions.get(email) ?? {
        baselineUnreadCount: null,
        currentUnreadCount: null,
        baselineTodayEmailCount: null,
        currentTodayEmailCount: null,
        nextEvent: undefined,
        lastRefreshedEpoch: epoch,
        unreadCountStale: false,
        initialized: true,
      };

      if (unread.status === 'fulfilled' && unread.value !== null && session.baselineUnreadCount === null) {
        session.baselineUnreadCount = unread.value;
        session.currentUnreadCount = unread.value;
        session.unreadCountStale = false;
      }
      if (today.status === 'fulfilled' && today.value !== null && session.baselineTodayEmailCount === null) {
        session.baselineTodayEmailCount = today.value;
        session.currentTodayEmailCount = today.value;
      }
      if (nextEvt.status === 'fulfilled' && nextEvt.value !== undefined && session.nextEvent === undefined) {
        session.nextEvent = nextEvt.value;
      }

      // The counts this attempt completed are fresh: the periodic refresh starts from here.
      if (baselineCaptured(session)) {
        this.baselineAttemptEpochs.delete(email);
        session.lastRefreshedEpoch = epoch;
      }

      // Nothing was read: hold no state, so the response shows no context at all.
      if (
        session.baselineUnreadCount === null
        && session.baselineTodayEmailCount === null
        && session.nextEvent === undefined
      ) return;

      this.sessions.set(email, session);
    } catch (err) {
      process.stderr.write(
        `[google-workspace-mcp] session baseline failed for ${email}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  /** Fire-and-forget async refresh, gated by epoch staleness. Never throws. */
  refresh(email: string, epoch: number): void {
    const session = this.sessions.get(email);
    // Until the baseline is captured, ensureBaseline retries the counts on this cadence.
    if (!session?.initialized || !baselineCaptured(session)) return;
    if (epoch - session.lastRefreshedEpoch < REFRESH_EPOCH_INTERVAL) return;
    void this._doRefresh(email, epoch);
  }

  /** Refresh the inbox-unread count immediately after a write that may change it. */
  async refreshUnreadCount(email: string): Promise<void> {
    const session = this.sessions.get(email);
    // With no baseline there is no delta to keep current; the next baseline read takes
    // the count as it is after the write.
    if (!session?.initialized || session.baselineUnreadCount === null) return;

    const version = (this.unreadRefreshVersions.get(email) ?? 0) + 1;
    this.unreadRefreshVersions.set(email, version);
    session.unreadCountStale = true;

    try {
      const unread = await fetchUnreadCount(email);
      if (
        this.sessions.get(email) !== session
        || this.unreadRefreshVersions.get(email) !== version
      ) return;
      session.currentUnreadCount = unread;
      session.unreadCountStale = false;
    } catch (err) {
      process.stderr.write(
        `[google-workspace-mcp] inbox unread refresh failed for ${email}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  /** Return current session data, or undefined if not tracked. */
  getContext(email: string): AccountSession | undefined {
    return this.sessions.get(email);
  }

  /**
   * Drop everything held for one account: its counts and its next event. Called when
   * the account is removed or Google revokes its access.
   */
  forget(email: string): void {
    this.sessions.delete(email);
    this.unreadRefreshVersions.delete(email);
    this.baselineAttemptEpochs.delete(email);
  }

  /** Clear all state (for testing). */
  reset(): void {
    this.sessions.clear();
    this.unreadRefreshVersions.clear();
    this.baselineAttemptEpochs.clear();
  }

  private async _doRefresh(email: string, epoch: number): Promise<void> {
    const session = this.sessions.get(email);
    if (!session) return;
    const unreadVersion = this.unreadRefreshVersions.get(email) ?? 0;

    try {
      const [unread, today, nextEvt] = await Promise.allSettled([
        fetchUnreadCount(email),
        fetchTodayEmailCount(email),
        fetchNextEvent(email),
      ]);

      // Guard against stale write: a newer refresh may have landed while we awaited
      if (session.lastRefreshedEpoch > epoch) return;

      if (
        unread.status === 'fulfilled'
        && (this.unreadRefreshVersions.get(email) ?? 0) === unreadVersion
      ) {
        session.currentUnreadCount = unread.value;
        session.unreadCountStale = false;
      }
      if (today.status === 'fulfilled') session.currentTodayEmailCount = today.value;
      if (nextEvt.status === 'fulfilled') session.nextEvent = nextEvt.value;
      session.lastRefreshedEpoch = epoch;
    } catch (err) {
      process.stderr.write(
        `[google-workspace-mcp] session refresh failed for ${email}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
}
