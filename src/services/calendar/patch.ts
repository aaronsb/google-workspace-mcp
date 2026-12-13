/**
 * Calendar patch — domain-specific hooks for the calendar service.
 *
 * Key customizations:
 * - List: default timeMin to today start, include calendarId in output
 * - Agenda: rich helper with day-range params, calendarId per event
 * - Freebusy: custom handler (POST body via --json, not --params)
 * - Create: custom response formatting with event details + --meet flag; colorId, recurrence, timeZone,
 *   reminders; eventType (out of office, focus time, working location, birthday)
 * - Delete: custom confirmation message
 */

import { createHash } from 'node:crypto';

import { call } from '../../google/client.js';
import { formatEventList, formatEventDetail, eventTypeLabel, describeReminders } from '../../server/formatting/markdown.js';
import { requireString, optionalString } from '../../server/handlers/validate.js';
import { allDayDate, exclusiveEndDate, allDayRange } from './dates.js';
import { eventColorId, parseRecurrence, parseReminders, isGiven, validTimeZone } from './event-fields.js';
import { birthdayRule, eventTypeParam, refuseTypedQuickAdd, typedEventFields, typedEventUpdate } from './event-types.js';
import { previewRetime, retimeRefusal, type UpdatePlan } from './decline-preview.js';
import type { ServicePatch, PatchContext } from '../../factory/types.js';
import type { HandlerResponse } from '../../server/formatting/markdown.js';

/** Format calendar list — name, access role, primary flag. */
function formatCalendarList(data: unknown): HandlerResponse {
  const raw = data as Record<string, unknown>;
  const items = (raw?.items ?? []) as Array<Record<string, unknown>>;

  if (items.length === 0) {
    return { text: 'No calendars found.', refs: { count: 0 } };
  }

  const lines = items.map(cal => {
    const id = String(cal.id ?? '');
    const summary = String(cal.summary ?? '(unnamed)');
    const role = String(cal.accessRole ?? '');
    const primary = cal.primary ? ' ★' : '';
    return `${summary}${primary} | ${role} | ${id}`;
  });

  return {
    text: `## Calendars (${items.length})\n\n${lines.join('\n')}`,
    refs: {
      count: items.length,
      calendarId: String(items[0]?.id ?? ''),
      calendars: items.map(c => ({ id: c.id, summary: c.summary })),
    },
  };
}

/** Format event list with calendarId enrichment. */
function formatEventListWithCalendar(data: unknown, ctx: PatchContext): HandlerResponse {
  const result = formatEventList(data);
  const calendarId = (ctx.params.calendarId as string) || 'primary';

  // Enrich refs with calendarId so follow-up get calls work on shared calendars
  result.refs = { ...result.refs, calendarId };

  // Add calendarId hint to output when not primary
  if (calendarId !== 'primary') {
    result.text = result.text.replace(
      /^## Events/,
      `## Events (calendar: ${calendarId})`,
    );
  }

  return result;
}

/** Format freebusy response into readable busy/free blocks. */
function formatFreeBusy(data: unknown, ctx: PatchContext): HandlerResponse {
  const raw = data as Record<string, unknown>;
  const calendars = (raw?.calendars ?? {}) as Record<string, { busy?: Array<{ start: string; end: string }>; errors?: Array<{ domain: string; reason: string }> }>;

  const parts: string[] = ['## Availability\n'];
  const allBusy: Array<{ calendar: string; start: string; end: string }> = [];

  for (const [calId, info] of Object.entries(calendars)) {
    // Surface API errors (e.g., permission denied on a calendar)
    if (info.errors && info.errors.length > 0) {
      const reasons = info.errors.map(e => e.reason).join(', ');
      parts.push(`**${calId}**: ⚠ Unable to check (${reasons})`);
      continue;
    }
    const busy = info.busy ?? [];
    if (busy.length === 0) {
      parts.push(`**${calId}**: Free for entire range`);
    } else {
      parts.push(`**${calId}**: ${busy.length} busy block${busy.length !== 1 ? 's' : ''}`);
      for (const block of busy) {
        const start = new Date(block.start).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
        const end = new Date(block.end).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
        parts.push(`  - ${start} – ${end}`);
        allBusy.push({ calendar: calId, start: block.start, end: block.end });
      }
    }
  }

  return {
    text: parts.join('\n'),
    refs: {
      calendars: Object.keys(calendars),
      busyBlocks: allBusy,
      timeMin: ctx.params.timeMin,
      timeMax: ctx.params.timeMax,
    },
  };
}

/** An event merged from one of the account's calendars. */
interface AgendaEvent {
  id: string;
  calendarId: string;
  calendarName: string;
  summary: string;
  location: string;
  /** RFC 3339 for a timed event; a bare YYYY-MM-DD for an all-day one. */
  start: string;
  /** Out of office, Focus time and so on; undefined for an ordinary event. */
  typeLabel?: string;
  end: string;
  allDay: boolean;
}

/**
 * Compute the agenda window.
 *
 * Every window starts at the START OF A DAY, which is what a person means when they
 * ask for their agenda. A rolling `[now, now+7d]` window is NOT a week: it silently
 * excludes everything earlier today. Do not reintroduce one.
 */
function agendaWindow(params: Record<string, unknown>): { timeMin: string; timeMax: string } {
  const startOfDay = (offsetDays: number): Date => {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    d.setHours(0, 0, 0, 0);
    return d;
  };

  if (params.tomorrow === true || params.tomorrow === 'true') {
    return { timeMin: startOfDay(1).toISOString(), timeMax: startOfDay(2).toISOString() };
  }
  const days = params.week === true || params.week === 'true'
    ? 7
    : Number(params.days ?? 1) || 1;
  return { timeMin: startOfDay(0).toISOString(), timeMax: startOfDay(days).toISOString() };
}

/** Render the merged agenda. Grouped by day, because that is how a day is read. */
function formatAgenda(events: AgendaEvent[], window: { timeMin: string; timeMax: string }): HandlerResponse {
  if (events.length === 0) {
    return {
      text: 'No events scheduled.',
      refs: { count: 0, timeMin: window.timeMin, timeMax: window.timeMax },
    };
  }

  const dayOf = (e: AgendaEvent) => e.start.slice(0, 10);
  const time = (e: AgendaEvent) =>
    e.allDay
      ? 'all day'
      : new Date(e.start).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });

  const lines: string[] = [];
  let currentDay = '';
  for (const e of events) {
    const day = dayOf(e);
    if (day !== currentDay) {
      currentDay = day;
      const label = new Date(`${day}T12:00:00`).toLocaleDateString('en-US', {
        weekday: 'long', month: 'short', day: 'numeric',
      });
      lines.push(`${lines.length ? '\n' : ''}### ${label}`);
    }
    const where = e.location ? ` — ${e.location}` : '';
    const whose = e.calendarName ? ` _(${e.calendarName})_` : '';
    const type = e.typeLabel ? ` (${e.typeLabel})` : '';
    lines.push(`- **${time(e)}** ${e.summary}${type}${where}${whose}`);
  }

  return {
    text: `## Agenda (${events.length} event${events.length === 1 ? '' : 's'})\n\n${lines.join('\n')}`,
    refs: {
      count: events.length,
      timeMin: window.timeMin,
      timeMax: window.timeMax,
      eventId: events[0]?.id,
      // calendarId per event: a follow-up `get` on a shared calendar needs it,
      // and it is the whole reason this operation exists rather than `list`.
      events: events.map((e) => ({ id: e.id, calendarId: e.calendarId, summary: e.summary })),
    },
  };
}

/**
 * Fields Google owns. events.update REPLACES the resource, so the existing event is read
 * and echoed back — but these are server-generated and must not be echoed with it.
 */
const READ_ONLY_EVENT_FIELDS = [
  'kind', 'etag', 'id', 'htmlLink', 'created', 'updated', 'iCalUID', 'sequence',
  'creator', 'organizer', 'hangoutLink', 'conferenceData',
];

/**
 * Remove an event's Meet link, preserving everything else about the event.
 *
 * The only call that removes a conference is a full events.update omitting
 * conferenceData — patch accepts `null` and `{}` with a 200 and changes nothing
 * (measured). A full update replaces the resource, so anything not echoed back is
 * DESTROYED: read the event, drop the server-owned fields, layer the caller's changes on
 * top, and send the result.
 *
 * `conferenceDataVersion: 1` is required for the omission to be honoured as a removal
 * rather than ignored as an unmanaged field.
 */
async function removeMeetLink(
  calendarId: string,
  eventId: string,
  changes: Record<string, unknown>,
  account: string,
  sendUpdates: SendUpdates,
): Promise<Record<string, unknown>> {
  const existing = await call('calendar', 'events.get',
    { calendarId, eventId }, { account }) as Record<string, unknown>;

  const preserved: Record<string, unknown> = { ...existing };
  for (const field of READ_ONLY_EVENT_FIELDS) delete preserved[field];

  // eventType is echoed: a full update without it makes the event `default`, and Google refuses
  // that for a typed event ("outOfOfficeProperties requires an event type of outOfOffice").
  // A full update sends focusTimeProperties whole, and a chatStatus change names only chatStatus,
  // so it is laid over the stored object. A working-location change already names every field.
  const merged: Record<string, unknown> = { ...changes };
  if (changes.focusTimeProperties && preserved.focusTimeProperties) {
    merged.focusTimeProperties = {
      ...(preserved.focusTimeProperties as Record<string, unknown>),
      ...(changes.focusTimeProperties as Record<string, unknown>),
    };
  }

  return await call('calendar', 'events.update', {
    calendarId,
    eventId,
    conferenceDataVersion: 1,
    sendUpdates,
    ...preserved,
    ...merged,
  }, { account }) as Record<string, unknown>;
}

/**
 * Who Google emails about an event write: `create`, `update` and `delete` here, and
 * `quickAdd` through the manifest default.
 *
 * Leave `sendUpdates` off and the Calendar API emails nobody: the guests are on the
 * event, but no invitation, update or cancellation goes out, and the call succeeds
 * without saying so. A caller who names guests means to invite them, so the default
 * here is 'all'; 'none' is one parameter away.
 */
const SEND_UPDATES = ['all', 'externalOnly', 'none'] as const;
type SendUpdates = typeof SEND_UPDATES[number];

function sendUpdatesParam(params: Record<string, unknown>): SendUpdates {
  const value = params.sendUpdates ?? 'all';
  if (!(SEND_UPDATES as readonly unknown[]).includes(value)) {
    throw new Error(`sendUpdates must be one of ${SEND_UPDATES.join(', ')} (got ${JSON.stringify(value)})`);
  }
  return value as SendUpdates;
}

/** `list` and `agenda` filter on `eventTypes`; `eventType` would be dropped without a word and every type listed. */
function refuseEventTypeFilter(params: Record<string, unknown>): void {
  if (params.eventType !== undefined) {
    throw new Error('To list events of a type, pass eventTypes (for example eventTypes: outOfOffice); eventType is for create');
  }
}

/** What `update` sends to Google, beyond what the preview gate needs: the query and the Meet removal. */
interface EventUpdate extends UpdatePlan {
  queryParams: Record<string, unknown>;
  removingMeet: boolean;
  sendUpdates: SendUpdates;
}

/**
 * The change an `update` makes, built once so that `previewUpdate` previews exactly the change
 * `update` applies (ADR-309).
 */
async function planUpdate(params: Record<string, unknown>, account: string): Promise<EventUpdate> {
  // events.patch takes `calendarId` + `eventId` via --params (path/query)
  // and the changed fields as a JSON body via --json. The manifest-driven
  // generator only emits --params, so without this handler the body is
  // empty and Google returns 200 without applying anything — silently.
  const eventId = requireString(params, 'eventId');
  const calendarId = (params.calendarId as string) || 'primary';

  const body: Record<string, unknown> = {};
  if (params.summary !== undefined) body.summary = String(params.summary);
  if (params.description !== undefined) body.description = String(params.description);
  if (params.location !== undefined) body.location = String(params.location);
  if (isGiven(params.colorId)) body.colorId = eventColorId(params.colorId);
  if (isGiven(params.reminders)) body.reminders = parseReminders(params.reminders);
  // `recurrence` REPLACES the event's whole rule list (patch semantics for arrays).
  const recurrence = isGiven(params.recurrence) ? parseRecurrence(params.recurrence) : undefined;
  if (recurrence) body.recurrence = recurrence;
  const timeZone = isGiven(params.timeZone) ? validTimeZone(params.timeZone) : undefined;
  Object.assign(body, typedEventUpdate(params));

  // All-day updates map start/end to `date` (YYYY-MM-DD); timed ones to
  // `dateTime` (RFC 3339).
  //
  // events.patch MERGES these nested objects rather than replacing them, so
  // sending `{ date }` onto an event that holds `{ dateTime }` leaves BOTH
  // fields set and Google rejects it with "Invalid start time". Send the
  // counterpart as an explicit null so the merge clears the old shape —
  // that null is what makes a timed <-> all-day conversion possible.
  const allDay = params.allDay === true;

  // Google requires start and end to share a shape. Patching one alone is
  // fine while the shape is unchanged, but a CONVERSION has to move both or
  // the event is left half-converted and comes back as a 400. Only one
  // supplied is the sole case that can go wrong, so the shape of the event
  // as it stands is fetched only then, or when a guest list needs it below.
  // Every other update still costs one API call, not two.
  //
  // The same read serves a time zone or a recurrence rule that arrives without a start and
  // end to say what shape the event is: a zone only applies to a timed event, and a rule on
  // a timed event needs a zone, which the event may already carry.
  let derivedStart: string | undefined;
  let derivedEnd: string | undefined;
  const oneSided = (params.start === undefined) !== (params.end === undefined);
  const noStartEnd = params.start === undefined && params.end === undefined;
  let existing: Record<string, unknown> | undefined;
  if (oneSided || (timeZone && noStartEnd) || (recurrence && !allDay && !timeZone)) {
    existing = await call('calendar', 'events.get',
      { calendarId, eventId }, { account }) as Record<string, unknown>;
  }
  const exStart = existing?.start as Record<string, unknown> | undefined;
  const exEnd = existing?.end as Record<string, unknown> | undefined;
  const existingIsAllDay = !exStart?.dateTime;

  if (oneSided && allDay !== existingIsAllDay) {
    // Converting TO all-day: the side the caller left out is derivable,
    // because a datetime projects onto a date by taking its date part.
    // Deriving from the EXISTING value rather than from the supplied one
    // preserves the event's span — a two-day meeting stays two days.
    if (allDay) {
      const counterpart = params.start === undefined ? exStart : exEnd;
      const raw = counterpart?.dateTime ?? counterpart?.date;
      if (typeof raw !== 'string') {
        throw new Error(
          'Converting to all-day needs both start and end, and the event on record ' +
          'has no usable counterpart to derive the missing one from.',
        );
      }
      if (params.start === undefined) derivedStart = allDayDate(raw);
      else derivedEnd = allDayDate(raw);
    } else {
      // Converting FROM all-day, the missing side is a datetime, and there
      // is no honest way to invent a time of day the caller never gave —
      // any choice silently rewrites when the event happens.
      throw new Error(
        'Converting an event from all-day to timed needs both start and end, ' +
        'because the missing one would need a time of day that only you can choose.',
      );
    }
  }

  const startValue = params.start ?? derivedStart;
  const endValue = params.end ?? derivedEnd;

  if (startValue !== undefined) {
    body.start = allDay
      ? { date: allDayDate(String(startValue)), dateTime: null }
      : { dateTime: String(startValue), date: null };
  }
  if (endValue !== undefined) {
    // The API's all-day end is EXCLUSIVE; the caller's is INCLUSIVE. Patching
    // an end without a start has no anchor to measure from, so the end date
    // itself is treated as the inclusive last day; `body.start` is left unset
    // either way, so the event keeps the start it already had.
    body.end = allDay
      ? { date: exclusiveEndDate(String(startValue ?? endValue), String(endValue)), dateTime: null }
      : { dateTime: String(endValue), date: null };
  }

  // A birthday's yearly rule follows its date, and Google keeps a stale one without a word when
  // the birthday moves off 29 February, so a move sets the rule for the new date. The event is
  // read for it once; the decline gate reuses the read.
  const newDate = (body.start as { date?: unknown } | undefined)?.date;
  if (typeof newDate === 'string' && !recurrence) {
    existing ??= await call('calendar', 'events.get', { calendarId, eventId }, { account }) as Record<string, unknown>;
    if (existing.eventType === 'birthday') body.recurrence = [birthdayRule(newDate)];
  }

  // The event's shape once this update lands. With no start or end given it is the shape on record.
  const targetTimed = noStartEnd ? existing !== undefined && !existingIsAllDay : !allDay;

  // Google expands a recurring timed event's rule in the zone of its start; refuse here
  // when neither the caller nor the event supplies one, rather than let Google 400.
  if (recurrence && targetTimed && !timeZone && !exStart?.timeZone) {
    throw new Error(
      'timeZone is required for a recurring timed event (an IANA name such as Europe/Amsterdam): ' +
      'Google expands the rule in that zone',
    );
  }

  // A time zone rides on both ends of a timed event. events.patch merges nested objects,
  // so `{ timeZone }` alone leaves the dateTime the event already has. An all-day event
  // has no zone to set, so it is skipped.
  let timeZoneSkipped = false;
  if (timeZone) {
    if (targetTimed) {
      body.start = { ...(body.start as Record<string, unknown> | undefined), timeZone };
      body.end = { ...(body.end as Record<string, unknown> | undefined), timeZone };
    } else {
      timeZoneSkipped = true;
    }
  }

  // attendees: comma-separated string → the event's new guest list. events.patch replaces the
  // attendees array whole, so the caller re-supplies every guest they want kept. A guest sent as a
  // bare { email } comes back as newly invited, their response and note gone, so a guest who
  // stays keeps their entry from the event on record.
  if (params.attendees !== undefined) {
    const attendeeList = String(params.attendees)
      .split(',')
      .map(e => e.trim())
      .filter(Boolean);
    if (attendeeList.length > 0) {
      existing ??= await call('calendar', 'events.get', { calendarId, eventId }, { account }) as Record<string, unknown>;
    }
    const onRecord = new Map(((existing?.attendees ?? []) as Array<Record<string, unknown>>)
      .map((a) => [String(a.email).toLowerCase(), a]));
    body.attendees = attendeeList.map((email) => onRecord.get(email.toLowerCase()) ?? { email });
  }

  // Build --params: note the conferenceDataVersion=1 requirement when creating a Meet link.
  const sendUpdates = sendUpdatesParam(params);
  const queryParams: Record<string, unknown> = { calendarId, eventId, sendUpdates };

  // Optional Meet link.
  //
  // ADDING is a patch: conferenceData.createRequest plus conferenceDataVersion=1.
  //
  // REMOVING is not, and the comment that used to sit here said Google forbids it.
  // Measured against live Google, that is not what happens: events.patch with
  // `conferenceData: null` returns 200 and leaves the link in place, and so does
  // `conferenceData: {}`. Removal works only through a FULL events.update that omits
  // conferenceData. Both silent-success shapes, indistinguishable from a refusal —
  // which is presumably how the claim survived unchallenged.
  //
  // events.update REPLACES the resource, so the existing event has to be read and
  // echoed back. Skipping that is not a style question: a naive update during this
  // investigation wiped the probe event's `location` without a word.
  //
  // None of which the agent should have to know. `meet: false` removes the link;
  // the read-modify-write lives here. See removeMeetLink below.
  const removingMeet = params.meet === false;
  if (params.meet === true) {
    const requestId = `meet-${eventId}-${Date.now()}`;
    body.conferenceData = {
      createRequest: {
        requestId,
        conferenceSolutionKey: { type: 'hangoutsMeet' },
      },
    };
    queryParams.conferenceDataVersion = 1;
  }

  // Removing the Meet link IS a change, even with no other field set. It used to
  // fall through to this guard and report "no field to change" for a request that
  // named one.
  if (Object.keys(body).length === 0 && !removingMeet) {
    if (timeZoneSkipped) {
      throw new Error('timeZone has nothing to change on an all-day event; all-day events carry no time zone');
    }
    throw new Error(
      'update requires at least one field to change: summary, start, end, description, location, attendees, meet, colorId, recurrence, timeZone, reminders, chatStatus, or the working location fields',
    );
  }

  return { calendarId, eventId, body, existing, queryParams, removingMeet, sendUpdates };
}

export const calendarPatch: ServicePatch = {
  beforeExecute: {
    // Default the range to "from the start of today" when the caller gave none.
    //
    // This used to reach into an argv slot and re-serialise its JSON:
    //   const i = args.indexOf('--params'); JSON.parse(args[i + 1]) …
    // — surgery on a command line, only because the seam WAS a command line.
    // The hook now receives the params themselves (ADR-103).
    list: async (params, ctx) => {
      refuseEventTypeFilter(ctx.params);
      if (params.timeMin) return params;
      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
      return { ...params, timeMin: todayStart };
    },
    quickAdd: async (params, ctx) => {
      refuseTypedQuickAdd(ctx.params);
      return params;
    },
  },

  formatList: (data: unknown, ctx: PatchContext) => {
    switch (ctx.operation) {
      case 'calendars':
        return formatCalendarList(data);
      default:
        return formatEventListWithCalendar(data, ctx);
    }
  },
  formatDetail: (data: unknown) => formatEventDetail(data),

  customHandlers: {
    /**
     * Agenda: every calendar the account can see, merged into one timeline.
     *
     * Built from raw Google, and reshaped here rather than anywhere below us.
     *
     * Two failure modes this deliberately avoids:
     *   - do NOT swallow per-calendar failures. A calendar you have lost access to
     *     must not contribute zero events in silence — surface it.
     *   - do NOT cap events per calendar without pagination. A busy calendar would
     *     silently lose the tail. Ask for the whole window we were asked for.
     */
    agenda: async (params, account): Promise<HandlerResponse> => {
      refuseEventTypeFilter(params);
      const window = agendaWindow(params);

      const calList = await call('calendar', 'calendarList.list', {}, { account }) as Record<string, unknown>;
      let calendars = ((calList.items ?? []) as Array<Record<string, unknown>>)
        .filter((c) => c.id);

      // Optional filter: match an id exactly, or a display name by substring.
      if (params.calendarId) {
        const needle = String(params.calendarId).toLowerCase();
        calendars = calendars.filter((c) =>
          String(c.id).toLowerCase() === needle ||
          String(c.summary ?? '').toLowerCase().includes(needle));
        if (calendars.length === 0) {
          return {
            text: `No calendar matches "${params.calendarId}". Use the \`calendars\` operation to list them.`,
            refs: { count: 0 },
          };
        }
      }

      const failures: string[] = [];
      const perCalendar = await Promise.all(calendars.map(async (cal) => {
        const calendarId = String(cal.id);
        const calendarName = String(cal.summary ?? calendarId);
        try {
          const res = await call('calendar', 'events.list', {
            calendarId,
            timeMin: window.timeMin,
            timeMax: window.timeMax,
            singleEvents: true,          // expand recurrences into instances
            orderBy: 'startTime',
            ...(isGiven(params.eventTypes) ? { eventTypes: String(params.eventTypes) } : {}),
          }, { account }) as Record<string, unknown>;

          return ((res.items ?? []) as Array<Record<string, unknown>>).map((e): AgendaEvent => {
            const start = e.start as { dateTime?: string; date?: string } | undefined;
            const end = e.end as { dateTime?: string; date?: string } | undefined;
            const allDay = !start?.dateTime;
            return {
              id: String(e.id ?? ''),
              calendarId,
              calendarName,
              summary: String(e.summary ?? '(no title)'),
              location: String(e.location ?? ''),
              start: String(start?.dateTime ?? start?.date ?? ''),
              end: String(end?.dateTime ?? end?.date ?? ''),
              allDay,
              typeLabel: eventTypeLabel(e),
            };
          });
        } catch (err) {
          // Do NOT swallow this. A calendar that cannot be read is information.
          failures.push(`${calendarName}: ${err instanceof Error ? err.message : String(err)}`);
          return [];
        }
      }));

      // Merge and sort. All-day events (a bare date) sort before timed events on
      // the same day, which is what a reader expects.
      const events = perCalendar.flat().sort((a, b) => a.start.localeCompare(b.start));

      const response = formatAgenda(events, window);
      if (failures.length > 0) {
        response.text += `\n\n> ⚠ ${failures.length} calendar(s) could not be read:\n` +
          failures.map((f) => `> - ${f}`).join('\n');
        response.refs = { ...response.refs, unreadableCalendars: failures };
      }
      return response;
    },

    freebusy: async (params, account): Promise<HandlerResponse> => {
      const timeMin = requireString(params, 'timeMin');
      const timeMax = requireString(params, 'timeMax');

      // Build calendar items list from attendees + own calendar (deduplicated)
      const seen = new Set<string>([account]);
      const items: Array<{ id: string }> = [{ id: account }];
      const addItem = (id: string) => { if (!seen.has(id)) { seen.add(id); items.push({ id }); } };

      if (params.attendees) {
        for (const email of String(params.attendees).split(',').map(e => e.trim()).filter(Boolean)) {
          addItem(email);
        }
      }
      if (params.calendarId) {
        for (const id of String(params.calendarId).split(',').map(e => e.trim()).filter(Boolean)) {
          addItem(id);
        }
      }

      const data = await call('calendar', 'freebusy.query', { timeMin, timeMax, items }, { account });
      return formatFreeBusy(data, { operation: 'freebusy', params, account });
    },

    create: async (params, account): Promise<HandlerResponse> => {
      const summary = requireString(params, 'summary');
      const start = requireString(params, 'start');
      const eventType = eventTypeParam(params);
      // A birthday is always one whole day; Google refuses one with a time.
      const allDay = params.allDay === true || eventType === 'birthday';
      // `end` is optional ONLY for all-day events (defaults to the start date).
      // A timed event without an end has no duration — reject it explicitly.
      const end = optionalString(params, 'end');
      if (!allDay && end === undefined) {
        throw new Error('end is required for timed events (or pass allDay: true for a date-only event)');
      }
      const calendarId = (params.calendarId as string) || 'primary';

      // Colour, recurrence and time zone are validated before anything is sent, so a bad
      // value is a readable error here and not a 400 from Google.
      const timeZone = isGiven(params.timeZone) ? validTimeZone(params.timeZone) : undefined;
      const recurrence = isGiven(params.recurrence) ? parseRecurrence(params.recurrence) : undefined;
      if (recurrence && !allDay && !timeZone) {
        // Google expands a recurring timed event's rule in the zone of its start and end.
        throw new Error(
          'timeZone is required for a recurring timed event (an IANA name such as Europe/Amsterdam): ' +
          'Google expands the rule in that zone',
        );
      }
      const colorId = isGiven(params.colorId) ? eventColorId(params.colorId) : undefined;
      const reminders = isGiven(params.reminders) ? parseReminders(params.reminders) : undefined;

      // Attendees are an ARRAY OF OBJECTS in the event body, not a repeated scalar.
      // All-day events use `date` (YYYY-MM-DD); timed ones use `dateTime` (RFC 3339).
      const body: Record<string, unknown> = { calendarId, summary, sendUpdates: sendUpdatesParam(params) };
      if (allDay) {
        body.start = { date: allDayDate(start) };
        // The Calendar API's all-day end date is EXCLUSIVE — one day after the
        // last day. `end` here is the caller's INCLUSIVE last day, and defaults
        // to the start date (a one-day event).
        body.end = { date: exclusiveEndDate(start, end ?? start) };
      } else {
        body.start = timeZone ? { dateTime: start, timeZone } : { dateTime: start };
        body.end = timeZone ? { dateTime: end, timeZone } : { dateTime: end };
      }
      if (recurrence) body.recurrence = recurrence;
      if (colorId) body.colorId = colorId;
      if (reminders) body.reminders = reminders;
      if (params.description) body.description = String(params.description);
      if (params.location) body.location = String(params.location);
      if (params.attendees) {
        body.attendees = String(params.attendees)
          .split(',').map((e) => e.trim()).filter(Boolean)
          .map((email) => ({ email }));
      }
      Object.assign(body, typedEventFields(eventType, params, allDay ? allDayDate(start) : start));

      if (params.meet) {
        // Ask Google to mint a Meet link. `requestId` is an IDEMPOTENCY KEY: reuse
        // it and Google reuses the conference instead of creating a second one.
        // Derive it deterministically from the event fields so a retried create
        // cannot double-book.
        const fingerprint = createHash('sha256')
          .update(JSON.stringify({ calendarId, summary, start, end, allDay, location: params.location ?? '' }))
          .digest('hex').slice(0, 32);
        body.conferenceData = {
          createRequest: {
            requestId: fingerprint,
            conferenceSolutionKey: { type: 'hangoutsMeet' },
          },
        };
        body.conferenceDataVersion = 1;   // required, or Google ignores conferenceData entirely
      }

      const data = await call('calendar', 'events.insert', body, { account }) as Record<string, unknown>;
      const meetLink = params.meet ? ' (with Google Meet)' : '';
      const allDayMarker = allDay ? ' (all day)' : '';
      const typeLabel = eventTypeLabel({ eventType });
      const when = allDay ? allDayRange(start, end) : `${start} – ${end}`;
      return {
        text: `Event created: **${summary}**${meetLink}${allDayMarker}\n\n` +
          `**When:** ${when}\n` +
          (typeLabel ? `**Type:** ${typeLabel}\n` : '') +
          (params.location ? `**Where:** ${params.location}\n` : '') +
          (body.recurrence ? `**Repeats:** ${(body.recurrence as string[]).join('; ')}\n` : '') +
          (colorId ? `**Colour:** ${colorId}\n` : '') +
          (reminders ? `**Reminders:** ${describeReminders(reminders)}\n` : '') +
          `**Calendar:** ${calendarId}\n` +
          `**Event ID:** ${data.id ?? 'unknown'}`,
        refs: {
          id: data.id, eventId: data.id, calendarId, summary, start, end, allDay,
          ...(eventType !== 'default' ? { eventType } : {}),
          ...(body.recurrence ? { recurrence: body.recurrence } : {}), ...(colorId ? { colorId } : {}),
        },
      };
    },

    delete: async (params, account): Promise<HandlerResponse> => {
      const eventId = requireString(params, 'eventId');
      const calendarId = (params.calendarId as string) || 'primary';
      await call('calendar', 'events.delete',
        { calendarId, eventId, sendUpdates: sendUpdatesParam(params) }, { account });
      return {
        text: `Event deleted: ${eventId}`,
        refs: { eventId, status: 'deleted' },
      };
    },

    previewUpdate: async (params, account): Promise<HandlerResponse> =>
      previewRetime(await planUpdate(params, account), account),

    update: async (params, account): Promise<HandlerResponse> => {
      const plan = await planUpdate(params, account);
      // Moving an event that declines conflicting invitations needs its preview first.
      const refusal = await retimeRefusal(plan, params.previewToken, account);
      if (refusal) return refusal;
      const { calendarId, eventId, body, queryParams, removingMeet, sendUpdates } = plan;

      const data = removingMeet
        ? await removeMeetLink(calendarId, eventId, body, account, sendUpdates)
        : await call('calendar', 'events.patch', {
          ...queryParams,
          ...body,
        }, { account }) as Record<string, unknown>;

      const changed = Object.keys(body);
      const meetLink = data.hangoutLink ? `\n**Meet:** ${data.hangoutLink}` : '';
      return {
        text: `Event updated: **${data.summary ?? eventId}**\n\n` +
          `**Event ID:** ${data.id ?? eventId}\n` +
          `**Calendar:** ${calendarId}\n` +
          `**Fields changed:** ${changed.join(', ')}` +
          meetLink,
        refs: {
          id: data.id,
          eventId: data.id ?? eventId,
          calendarId,
          changed,
          ...(data.hangoutLink ? { meetLink: data.hangoutLink } : {}),
        },
      };
    },
  },
};
