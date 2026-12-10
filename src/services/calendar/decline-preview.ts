/**
 * The preview gate for moving an event that declines conflicting invitations (ADR-309).
 *
 * An out-of-office or focus-time event made in Google Calendar can decline invitations that
 * overlap it. Moving or stretching such an event makes Google decline the meetings in the new
 * window, and each decline goes to that meeting's organizer, after the call returns and on
 * meetings the call never saw. `sendUpdates` does not govern those declines: the event has no
 * guests of its own. So a change to its timing is a write whose effect the caller cannot see,
 * and it runs only with a token from `previewUpdate`, which lists what would be declined.
 *
 * Events this server creates decline nothing (event-types.ts); the gate is for ones made in
 * Calendar. Every other update runs without it.
 */

import { call } from '../../google/client.js';
import { checkPreviewToken, describeTokenFailure, mintPreviewToken } from '../../server/preview-gate.js';
import type { HandlerResponse } from '../../server/formatting/markdown.js';

export const RETIME_KIND = 'calendar.event.retime';

const GATED_BECAUSE =
  'It moves an event that declines conflicting invitations, so Google would decline the meetings in its new ' +
  'window and send each decline to the meeting\'s organizer';

/** What an `update` sends, built once so `previewUpdate` previews exactly what `update` applies. */
export interface UpdatePlan {
  calendarId: string;
  eventId: string;
  /** The events.patch body. */
  body: Record<string, unknown>;
  /** The event as stored, when building the change needed to read it. */
  existing?: Record<string, unknown>;
}

type DeclineMode = 'declineAllConflictingInvitations' | 'declineOnlyNewConflictingInvitations';

/** The event's auto-decline mode, when it declines anything. */
function declineModeOf(event: Record<string, unknown>): DeclineMode | undefined {
  const props = (event.eventType === 'outOfOffice' ? event.outOfOfficeProperties
    : event.eventType === 'focusTime' ? event.focusTimeProperties
      : undefined) as Record<string, unknown> | undefined;
  const mode = props?.autoDeclineMode;
  return mode === 'declineAllConflictingInvitations' || mode === 'declineOnlyNewConflictingInvitations' ? mode : undefined;
}

/** Whether the change moves when the event happens. */
function changesTiming(body: Record<string, unknown>): boolean {
  return body.start !== undefined || body.end !== undefined || body.recurrence !== undefined;
}

interface Gated {
  event: Record<string, unknown>;
  mode: DeclineMode;
}

/** The event and its mode when this change needs a preview; undefined when it does not. */
async function gateFor(plan: UpdatePlan, account: string): Promise<Gated | undefined> {
  if (!changesTiming(plan.body)) return undefined;
  const event = plan.existing ?? await call('calendar', 'events.get',
    { calendarId: plan.calendarId, eventId: plan.eventId }, { account }) as Record<string, unknown>;
  const mode = declineModeOf(event);
  return mode ? { event, mode } : undefined;
}

/**
 * What the token binds: the event, its timing as stored, and the change. A Meet link's
 * request id is made fresh for each call, so it is left out.
 */
function payload(plan: UpdatePlan, event: Record<string, unknown>): unknown {
  const { conferenceData: _meet, ...change } = plan.body;
  return {
    calendarId: plan.calendarId,
    eventId: plan.eventId,
    before: { start: event.start, end: event.end, recurrence: event.recurrence },
    change,
  };
}

/** The refusal `update` returns for a gated change without a valid token; undefined to go ahead. */
export async function retimeRefusal(
  plan: UpdatePlan, previewToken: unknown, account: string,
): Promise<HandlerResponse | undefined> {
  const gated = await gateFor(plan, account);
  if (!gated) return undefined;
  const check = checkPreviewToken(previewToken, RETIME_KIND, account, payload(plan, gated.event));
  if (check.ok) return undefined;
  return {
    text: `**Not changed.** ${describeTokenFailure(check, 'update', 'previewUpdate', GATED_BECAUSE)}`,
    refs: { eventId: plan.eventId, calendarId: plan.calendarId, blocked: true },
  };
}

/** A start or end as stored or as sent: its dateTime, or its date for an all-day value. */
function when(value: unknown): string | undefined {
  const v = value as { dateTime?: unknown; date?: unknown } | undefined;
  if (typeof v?.dateTime === 'string') return v.dateTime;
  if (typeof v?.date === 'string') return v.date;
  return undefined;
}

/** Google's own limit on one page of events.list. */
const MAX_LISTED = 250;
/** How many declined meetings the preview names; the count covers the rest. */
const SHOWN = 20;

/** Invitations from others in the window that are not declined yet, other than the event itself. */
function wouldBeDeclined(items: Array<Record<string, unknown>>, eventId: string): Array<Record<string, unknown>> {
  return items.filter((item) => {
    if (item.id === eventId || item.recurringEventId === eventId || item.status === 'cancelled') return false;
    if ((item.organizer as { self?: boolean } | undefined)?.self) return false;
    const me = (item.attendees as Array<{ self?: boolean; responseStatus?: string }> | undefined)?.find((a) => a.self);
    return me !== undefined && me.responseStatus !== 'declined';
  });
}

/** `previewUpdate`: what the change would decline, and the token `update` needs for it. */
export async function previewRetime(plan: UpdatePlan, account: string): Promise<HandlerResponse> {
  const gated = await gateFor(plan, account);
  if (!gated) {
    return {
      text: 'This change needs no preview: it does not move an event that declines conflicting invitations. ' +
        'Call `update` with the same parameters.',
      refs: { eventId: plan.eventId, calendarId: plan.calendarId, previewNeeded: false },
    };
  }
  const { event, mode } = gated;
  const props = (event.outOfOfficeProperties ?? event.focusTimeProperties) as Record<string, unknown> | undefined;
  const message = typeof props?.declineMessage === 'string' && props.declineMessage ? props.declineMessage : undefined;
  const newStart = when(plan.body.start) ?? when(event.start);
  const newEnd = when(plan.body.end) ?? when(event.end);

  const lines = [
    `**Preview: changing when "${String(event.summary ?? plan.eventId)}" happens.** Nothing has changed yet.`,
    '',
    `It ${mode === 'declineAllConflictingInvitations' ? 'declines every invitation' : 'declines new invitations'} that ` +
      `overlaps it${message ? `, with the message "${message}"` : ''}.`,
    `**Now:** ${when(event.start)} – ${when(event.end)}`,
    `**After:** ${newStart} – ${newEnd}`,
  ];
  if (plan.body.recurrence !== undefined) {
    lines.push(`**Repeat rule after:** ${(plan.body.recurrence as string[]).join('; ')}`);
  }

  let declined: Array<Record<string, unknown>> = [];
  let more = false;
  if (mode === 'declineAllConflictingInvitations' && newStart && newEnd) {
    const listed = await call('calendar', 'events.list', {
      calendarId: plan.calendarId, timeMin: newStart, timeMax: newEnd,
      singleEvents: true, orderBy: 'startTime', maxResults: MAX_LISTED,
    }, { account }) as { items?: Array<Record<string, unknown>>; nextPageToken?: string };
    declined = wouldBeDeclined(listed.items ?? [], plan.eventId);
    more = Boolean(listed.nextPageToken);
    lines.push('');
    if (declined.length === 0 && !more) {
      lines.push('No invitation overlaps the new window, so nothing is declined now. Invitations that arrive later for that window will be.');
    } else {
      lines.push(
        `Google will decline ${more ? 'at least ' : ''}${declined.length} invitation${declined.length === 1 ? '' : 's'} ` +
        'that overlap the new window, and send your decline to each organizer:',
      );
      for (const item of declined.slice(0, SHOWN)) {
        const organizer = (item.organizer as { email?: string } | undefined)?.email ?? 'unknown organizer';
        lines.push(`- ${String(item.summary ?? '(no title)')} — ${when(item.start)} — organized by ${organizer}`);
      }
      if (declined.length > SHOWN) lines.push(`- …and ${declined.length - SHOWN} more`);
      if (more) lines.push(`The window holds more than ${MAX_LISTED} events, so this list stops before the end.`);
    }
    if (plan.body.recurrence !== undefined) {
      lines.push('These are the conflicts of the first occurrence; later occurrences decline their own conflicts too.');
    }
  } else {
    lines.push('', 'No meeting already on the calendar is declined; invitations that arrive later for the new window will be.');
  }

  const previewToken = mintPreviewToken(RETIME_KIND, account, payload(plan, event));
  lines.push('', 'To make this change, call `update` with the same parameters and previewToken:', `\`${previewToken}\``);
  return {
    text: lines.join('\n'),
    refs: {
      eventId: plan.eventId, calendarId: plan.calendarId, previewNeeded: true, autoDeclineMode: mode,
      wouldDecline: declined.length, ...(more ? { wouldDeclineAtLeast: true } : {}), previewToken,
    },
  };
}
