/**
 * Event fields the Calendar API takes as-is but a model has to be told how to spell:
 * the colour id, the recurrence rule lines, the time zone and the reminders.
 */

/**
 * Whether a parameter was given. Tool arguments are not checked against the input schema, so a
 * colour may arrive as a number or a rule list as an array; presence is decided here, not by type.
 */
export function isGiven(raw: unknown): boolean {
  return raw !== undefined && raw !== null && String(raw).trim() !== '';
}

/** An event's `reminders` field: the calendar's defaults, or the overrides that replace them. */
export interface EventReminders {
  useDefault: boolean;
  overrides: Array<{ method: 'popup' | 'email'; minutes: number }>;
}

/** Google's limits on an event's reminder overrides. */
const MAX_REMINDERS = 5;
const MAX_REMINDER_MINUTES = 40320; // four weeks

/**
 * An event's `reminders`, from the one-string form the tool takes: `default` for the
 * calendar's default reminders, `none` for no reminders, or a comma-separated list of
 * `method:minutes` overrides such as `popup:10080,email:1440`, kept in the order given.
 *
 * The overrides are always sent, even empty: events.patch merges a nested object, so
 * `{ useDefault: true }` alone would leave the event's old overrides in place.
 */
export function parseReminders(raw: unknown): EventReminders {
  const value = String(raw).trim();
  if (value.toLowerCase() === 'default') return { useDefault: true, overrides: [] };
  if (value.toLowerCase() === 'none') return { useDefault: false, overrides: [] };
  const entries = value.split(',').map((e) => e.trim()).filter(Boolean);
  if (entries.length > MAX_REMINDERS) {
    throw new Error(`reminders takes at most ${MAX_REMINDERS} overrides, the most Google allows on one event; got ${entries.length}`);
  }
  const overrides = entries.map((entry) => {
    const match = /^([a-z]+):(.+)$/i.exec(entry);
    if (!match) {
      throw new Error(
        `reminders must be "default", "none", or a comma-separated list of popup:MINUTES or email:MINUTES ` +
        `(for example popup:10080,email:1440), got "${entry}"`,
      );
    }
    const method = match[1].toLowerCase();
    if (method !== 'popup' && method !== 'email') {
      throw new Error(`a reminder's method must be popup or email, got "${match[1]}"`);
    }
    const minutes = Number(match[2]);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_REMINDER_MINUTES) {
      throw new Error(`a reminder's minutes must be a whole number between 0 and ${MAX_REMINDER_MINUTES} (four weeks), got "${match[2]}"`);
    }
    return { method: method as 'popup' | 'email', minutes };
  });
  return { useDefault: false, overrides };
}

/** An IANA time zone name, checked the way the runtime resolves it so a bad one is refused before Google sees it. */
export function validTimeZone(raw: unknown): string {
  const value = String(raw).trim();
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
  } catch {
    throw new Error(`timeZone must be an IANA time zone name such as Europe/Amsterdam, got "${value}"`);
  }
  return value;
}

/** An event's colour is one of eleven ids, "1" to "11" (the `event` set of the Calendar colors resource). */
export function eventColorId(raw: unknown): string {
  const value = String(raw).trim();
  if (!/^(?:[1-9]|1[01])$/.test(value)) {
    throw new Error(`colorId must be a number from 1 to 11 (the Calendar API's event colours), got "${value}"`);
  }
  return value;
}

const RULE_LINE = /^((?:RRULE|EXRULE|RDATE|EXDATE))([:;])/i;

/**
 * The `recurrence` array of an event, from the one-string form the tool takes: one RFC 5545 line per
 * line of the string, or an array of such lines (RRULE, EXRULE, RDATE or EXDATE). A bare rule that starts with FREQ= gets its
 * RRULE: prefix, so `FREQ=WEEKLY;BYDAY=MO` and `RRULE:FREQ=WEEKLY;BYDAY=MO` mean the same thing.
 * The keyword is upper-cased. Anything else is refused here, with the accepted forms named, rather than sent to Google to 400.
 */
export function parseRecurrence(raw: unknown): string[] {
  const lines = (Array.isArray(raw) ? raw.map(String).join('\n') : String(raw)).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    throw new Error('recurrence needs at least one line, for example RRULE:FREQ=WEEKLY;BYDAY=MO');
  }
  return lines.map((line) => {
    if (RULE_LINE.test(line)) return line.replace(RULE_LINE, (_m, kw: string, sep: string) => kw.toUpperCase() + sep);
    if (/^FREQ=/i.test(line)) return `RRULE:${line}`;
    throw new Error(
      `recurrence lines must start with RRULE:, EXRULE:, RDATE: or EXDATE: ` +
      `(for example RRULE:FREQ=WEEKLY;BYDAY=MO), got "${line}"`,
    );
  });
}
