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
import { getActivePolicies } from '../../factory/safety.js';
import type { HandlerResponse } from '../../server/formatting/markdown.js';

export const RETIME_KIND = 'calendar.event.retime';

const GATED_BECAUSE =
  'It moves an event that declines conflicting invitations: Google would decline the meetings in its new ' +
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

/** The decline message the event sends with each decline, when it has one. */
function declineMessageOf(event: Record<string, unknown>): string | undefined {
  const props = (event.outOfOfficeProperties ?? event.focusTimeProperties) as Record<string, unknown> | undefined;
  return typeof props?.declineMessage === 'string' && props.declineMessage ? props.declineMessage : undefined;
}

/**
 * What the token binds: the event, its timing and decline settings as stored, and the
 * change. A mode or message changed in Calendar after the preview voids it, because the
 * preview described the old one. A Meet link's request id is made fresh for each call, so it
 * is left out.
 */
function payload(plan: UpdatePlan, gated: Gated): unknown {
  const { conferenceData: _meet, attendees, ...rest } = plan.body;
  // A guest who stays is sent as the entry Google holds, which changes when they reply. The token
  // covers the addresses the caller gave, so a reply between preview and update does not void it.
  const change = attendees === undefined ? rest
    : { ...rest, attendees: (attendees as Array<{ email?: unknown }>).map((a) => a.email) };
  const { event, mode } = gated;
  return {
    calendarId: plan.calendarId,
    eventId: plan.eventId,
    before: { start: event.start, end: event.end, recurrence: event.recurrence, mode, message: declineMessageOf(event) },
    change,
  };
}

/**
 * Why a gated change cannot run at all, whatever the token: the event was deleted (events.get
 * still answers for it, #269), or the draft-only-email policy forbids mail leaving on the
 * user's behalf and Google would mail each decline to an organizer, as a forwarding filter
 * would forward (ADR-309). Undefined when the change may run with a token.
 */
function cannotRun(gated: Gated): string | undefined {
  if (gated.event.status === 'cancelled') {
    return '**This event was deleted.** It is no longer on the calendar, so there is nothing to move.';
  }
  if (getActivePolicies().some((p) => p.name === 'draft-only-email')) {
    return 'The draft-only-email safety policy is active: no email may leave on your behalf, and moving this event ' +
      'would make Google send a decline to the organizer of each meeting in its new window. ' +
      'Make this change in Google Calendar.';
  }
  return undefined;
}

/** The refusal `update` returns for a gated change without a valid token; undefined to go ahead. */
export async function retimeRefusal(
  plan: UpdatePlan, previewToken: unknown, account: string,
): Promise<HandlerResponse | undefined> {
  const gated = await gateFor(plan, account);
  if (!gated) return undefined;
  const why = cannotRun(gated);
  if (why) {
    return { text: `**Not changed.** ${why}`, refs: { eventId: plan.eventId, calendarId: plan.calendarId, blocked: true } };
  }
  const check = checkPreviewToken(previewToken, RETIME_KIND, account, payload(plan, gated));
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

/** The zone a start or end names, when it names one. */
function zoneOf(value: unknown): string | undefined {
  const zone = (value as { timeZone?: unknown } | undefined)?.timeZone;
  return typeof zone === 'string' && zone ? zone : undefined;
}

/** Minutes `zone` is ahead of UTC at the instant `utcMs`. */
function offsetMinutes(zone: string, utcMs: number): number {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
    .formatToParts(new Date(utcMs)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}

/**
 * A start or end as an absolute RFC 3339 instant, which events.list requires for timeMin and
 * timeMax. A value with an offset is kept; a local time, or a date (midnight), is read in
 * `zone`, the zone the event's times are in.
 */
function instant(value: string, zone: string): string {
  if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(value)) return value;
  const local = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value;
  const asUtc = Date.parse(`${local}Z`);
  // Two passes settle the offset on either side of a daylight-saving change.
  const first = asUtc - offsetMinutes(zone, asUtc) * 60_000;
  return new Date(asUtc - offsetMinutes(zone, first) * 60_000).toISOString();
}

/** The zone the event's times are read in: the change's, the event's, else its calendar's. */
async function zoneFor(plan: UpdatePlan, event: Record<string, unknown>, account: string): Promise<string> {
  const named = zoneOf(plan.body.start) ?? zoneOf(plan.body.end) ?? zoneOf(event.start) ?? zoneOf(event.end);
  if (named) return named;
  const calendar = await call('calendar', 'calendars.get', { calendarId: plan.calendarId }, { account }) as { timeZone?: string };
  return calendar.timeZone ?? 'UTC';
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
  const why = cannotRun(gated);
  if (why) {
    return {
      text: `${why} No previewToken issued.`,
      refs: { eventId: plan.eventId, calendarId: plan.calendarId, previewNeeded: true, blocked: true },
    };
  }
  const { event, mode } = gated;
  const message = declineMessageOf(event);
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

  let declined: Array<Record<string, unknown>> | undefined;
  let more = false;
  lines.push('');
  if (mode === 'declineOnlyNewConflictingInvitations') {
    declined = [];
    lines.push('No meeting already on the calendar is declined; invitations that arrive later for the new window will be.');
  } else if (plan.body.recurrence !== undefined) {
    // The new occurrences are where Google declines, and they are not on the calendar yet.
    lines.push(
      'Google will decline the invitations that overlap any occurrence under the new rule, and send your decline to ' +
      'each organizer. This preview cannot list them: the new occurrences do not exist until the change is made.',
    );
  } else if (newStart && newEnd) {
    const zone = await zoneFor(plan, event, account);
    const listed = await call('calendar', 'events.list', {
      calendarId: plan.calendarId, timeMin: instant(newStart, zone), timeMax: instant(newEnd, zone),
      singleEvents: true, orderBy: 'startTime', maxResults: MAX_LISTED,
    }, { account }) as { items?: Array<Record<string, unknown>>; nextPageToken?: string };
    declined = wouldBeDeclined(listed.items ?? [], plan.eventId);
    more = Boolean(listed.nextPageToken);
    if (declined.length === 0) {
      lines.push(more
        ? `None of the first ${MAX_LISTED} events in the new window is an invitation Google would decline; the window holds more, which this preview did not check.`
        : 'No invitation overlaps the new window, so nothing is declined now. Invitations that arrive later for that window will be.');
    } else {
      lines.push(
        `Google will decline ${more ? 'at least ' : ''}${declined.length} ` +
        `${declined.length === 1 ? 'invitation that overlaps' : 'invitations that overlap'} the new window, ` +
        'and send your decline to each organizer:',
      );
      for (const item of declined.slice(0, SHOWN)) {
        const organizer = (item.organizer as { email?: string } | undefined)?.email ?? 'unknown organizer';
        lines.push(`- ${String(item.summary ?? '(no title)')} — ${when(item.start)} — organized by ${organizer}`);
      }
      if (declined.length > SHOWN) lines.push(`- …and ${declined.length - SHOWN} more`);
      if (more) lines.push(`The window holds more than ${MAX_LISTED} events, so this list stops before the end.`);
    }
  }

  const previewToken = mintPreviewToken(RETIME_KIND, account, payload(plan, gated));
  lines.push('', 'To make this change, call `update` with the same parameters and previewToken:', `\`${previewToken}\``);
  return {
    text: lines.join('\n'),
    refs: {
      eventId: plan.eventId, calendarId: plan.calendarId, previewNeeded: true, autoDeclineMode: mode,
      ...(declined ? { wouldDecline: declined.length } : {}), ...(more ? { wouldDeclineAtLeast: true } : {}), previewToken,
    },
  };
}
