/**
 * Event types: out of office, focus time, working location and birthday events.
 *
 * Google sets an event's type when it is created and never changes it. Each type has its own
 * properties object and fixed values for a few ordinary fields, and Google refuses an event that
 * gets them wrong. The fixed values are set here so the caller does not have to know them; the
 * rest of the rules (timed only, primary calendar only, which accounts have the feature) are left
 * to Google, whose refusals name the rule that was broken.
 * See https://developers.google.com/workspace/calendar/api/guides/event-types and
 * https://developers.google.com/workspace/calendar/api/guides/calendar-status.
 */

/** The types `create` can make. Google refuses `fromGmail` on insert. */
export const CREATABLE_EVENT_TYPES = ['default', 'outOfOffice', 'focusTime', 'workingLocation', 'birthday'] as const;
export type CreatableEventType = typeof CREATABLE_EVENT_TYPES[number];

const CHAT_STATUSES = ['available', 'doNotDisturb'] as const;
const WORKING_LOCATIONS = ['homeOffice', 'officeLocation', 'customLocation'] as const;

/** The office fields of a working location, by tool parameter. */
const OFFICE_FIELDS = {
  officeBuildingId: 'buildingId',
  officeFloorId: 'floorId',
  officeFloorSectionId: 'floorSectionId',
  officeDeskId: 'deskId',
} as const;

const WORKING_LOCATION_PARAMS = ['workingLocation', 'workingLocationLabel', ...Object.keys(OFFICE_FIELDS)];

const given = (params: Record<string, unknown>, name: string): boolean =>
  params[name] !== undefined && params[name] !== null && String(params[name]).trim() !== '';

function oneOf<T extends string>(name: string, raw: unknown, allowed: readonly T[]): T {
  const value = String(raw).trim();
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${name} must be one of ${allowed.join(', ')} (got ${JSON.stringify(raw)})`);
  }
  return value as T;
}

/** Refuse the event-type parameters on `quickAdd`, which makes ordinary events and would drop them. */
export function refuseTypedQuickAdd(params: Record<string, unknown>): void {
  const stray = ['eventTypes', 'chatStatus', ...WORKING_LOCATION_PARAMS].filter((n) => given(params, n));
  if (given(params, 'eventType') && String(params.eventType).trim() !== 'default') stray.unshift('eventType');
  if (stray.length > 0) {
    throw new Error(`quickAdd makes an ordinary event and takes no ${stray.join(', ')}; use create for an event of a type`);
  }
}

/** The type asked for on `create`, `default` when none was given. */
export function eventTypeParam(params: Record<string, unknown>): CreatableEventType {
  if (given(params, 'eventTypes')) {
    throw new Error('eventTypes filters `list` and `agenda`; to make an event of a type, pass eventType');
  }
  if (!given(params, 'eventType')) return 'default';
  if (String(params.eventType).trim() === 'fromGmail') {
    throw new Error('fromGmail events are made by Gmail; the Calendar API cannot create them');
  }
  return oneOf('eventType', params.eventType, CREATABLE_EVENT_TYPES);
}

/** The `workingLocationProperties` the working-location parameters describe. */
function workingLocationProperties(params: Record<string, unknown>, replacing = false): Record<string, unknown> {
  if (!given(params, 'workingLocation')) {
    throw new Error(
      'workingLocation is required for a working location: homeOffice, officeLocation or customLocation',
    );
  }
  const kind = oneOf('workingLocation', params.workingLocation, WORKING_LOCATIONS);
  const label = given(params, 'workingLocationLabel') ? String(params.workingLocationLabel) : undefined;
  const officeGiven = Object.keys(OFFICE_FIELDS).filter((p) => given(params, p));

  if (kind === 'homeOffice') {
    if (label !== undefined || officeGiven.length > 0) {
      throw new Error(
        `homeOffice takes no label or office fields (got ${[...(label !== undefined ? ['workingLocationLabel'] : []), ...officeGiven].join(', ')})`,
      );
    }
    return { type: kind, homeOffice: {} };
  }
  if (kind === 'customLocation') {
    if (officeGiven.length > 0) {
      throw new Error(`customLocation takes only workingLocationLabel, not ${officeGiven.join(', ')}`);
    }
    // On update, events.patch merges into the location already stored, so a label left out
    // is sent as null; otherwise the old one would stay.
    return { type: kind, customLocation: label !== undefined ? { label } : replacing ? { label: null } : {} };
  }
  const office: Record<string, string | null> = {};
  if (label !== undefined) office.label = label;
  else if (replacing) office.label = null;
  for (const [p, field] of Object.entries(OFFICE_FIELDS)) {
    if (officeGiven.includes(p)) office[field] = String(params[p]);
    else if (replacing) office[field] = null;
  }
  return { type: kind, officeLocation: office };
}

/** Refuse a type-specific parameter on an event of another type, rather than drop it. */
function refuseForeign(params: Record<string, unknown>, names: string[], owner: string): void {
  const stray = names.filter((n) => given(params, n));
  if (stray.length > 0) {
    throw new Error(`${stray.join(', ')} applies only to ${owner} events`);
  }
}

/**
 * The yearly rule Google requires for a birthday on `date` (YYYY-MM-DD): a special one for
 * 29 February, which repeats on the last day of February, and a plain one otherwise.
 */
export function birthdayRule(date: string): string {
  return date.endsWith('-02-29') ? 'RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1' : 'RRULE:FREQ=YEARLY';
}

/**
 * The fields `events.insert` needs for the type, beyond the ones every event has.
 *
 * Out of office and focus time are sent with `autoDeclineMode: declineNone`. The other modes
 * decline invitations on the caller's calendar after the call returns, which is a standing
 * effect (ADR-309). Creating with them would need a preview of its own, so they are not
 * offered; moving an event made in Calendar with one goes through decline-preview.ts.
 */
export function typedEventFields(
  eventType: CreatableEventType,
  params: Record<string, unknown>,
  startDate: string,
): Record<string, unknown> {
  if (eventType !== 'focusTime') refuseForeign(params, ['chatStatus'], 'focusTime');
  if (eventType !== 'workingLocation') refuseForeign(params, WORKING_LOCATION_PARAMS, 'workingLocation');

  switch (eventType) {
    case 'default':
      return {};
    case 'outOfOffice':
      return {
        eventType,
        transparency: 'opaque',
        outOfOfficeProperties: { autoDeclineMode: 'declineNone' },
      };
    case 'focusTime':
      return {
        eventType,
        transparency: 'opaque',
        focusTimeProperties: {
          autoDeclineMode: 'declineNone',
          ...(given(params, 'chatStatus') ? { chatStatus: oneOf('chatStatus', params.chatStatus, CHAT_STATUSES) } : {}),
        },
      };
    case 'workingLocation':
      return {
        eventType,
        visibility: 'public',
        transparency: 'transparent',
        workingLocationProperties: workingLocationProperties(params),
      };
    case 'birthday':
      // Google accepts one rule per date and refuses a birthday with a time, so neither is the caller's to set.
      if (given(params, 'recurrence')) {
        throw new Error('A birthday repeats yearly by itself; leave recurrence out');
      }
      if (params.allDay === false) {
        throw new Error('A birthday is an all-day event; leave allDay out or pass true');
      }
      return {
        eventType,
        visibility: 'private',
        transparency: 'transparent',
        birthdayProperties: { type: 'birthday' },
        recurrence: [birthdayRule(startDate)],
      };
  }
}

/**
 * The type-specific changes an `update` carries, as `events.patch` fields.
 *
 * events.patch merges nested objects, so a working location sent as one kind would keep the
 * object of the kind it replaces, and the details of the same kind that the caller left out.
 * Both are sent as null, the same way start and end clear the shape they leave.
 */
export function typedEventUpdate(params: Record<string, unknown>): Record<string, unknown> {
  if (given(params, 'eventTypes')) {
    throw new Error('eventTypes filters `list` and `agenda`; it changes nothing on update');
  }
  if (given(params, 'eventType')) {
    throw new Error(
      "eventType cannot change after an event is created (Google keeps the type it was made with); " +
      'delete the event and create it again with the new type',
    );
  }
  const body: Record<string, unknown> = {};
  if (given(params, 'chatStatus')) {
    body.focusTimeProperties = { chatStatus: oneOf('chatStatus', params.chatStatus, CHAT_STATUSES) };
  }
  if (WORKING_LOCATION_PARAMS.some((p) => given(params, p))) {
    const props = workingLocationProperties(params, true);
    for (const kind of WORKING_LOCATIONS) if (!(kind in props)) props[kind] = null;
    body.workingLocationProperties = props;
  }
  return body;
}
