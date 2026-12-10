/**
 * planGrant — how a grant change builds its request (ADR-207).
 *
 * Each install's token is its grant. A change keeps every service the token holds unless
 * the caller says `replace`, and a service the caller does not name keeps its level. The
 * scope URLs below are spelled out rather than read from the maps, so a change to a map
 * that alters what a plan requests fails here.
 */
import { describe, expect, it } from 'vitest';

import { levelsFromScopes, planGrant } from '../../accounts/grant.js';

const G = 'https://www.googleapis.com/auth/';
const BASE = ['openid', `${G}userinfo.email`];

/** The 16 scopes of an account authorized for every service with full access. */
const FULL = [
  ...BASE,
  `${G}gmail.modify`, `${G}gmail.settings.basic`, `${G}drive`, `${G}calendar`, `${G}spreadsheets`,
  `${G}documents`, `${G}tasks`, `${G}presentations`,
  `${G}meetings.space.created`, `${G}meetings.space.readonly`, `${G}meetings.space.settings`,
  `${G}contacts`, `${G}contacts.other.readonly`, `${G}directory.readonly`,
];

const sorted = (xs: string[]) => [...xs].sort();

describe('levelsFromScopes', () => {
  it('reads every service as full access from a full grant', () => {
    expect(Object.fromEntries(levelsFromScopes(FULL))).toEqual({
      gmail: 'readwrite', drive: 'readwrite', calendar: 'readwrite', sheets: 'readwrite', docs: 'readwrite',
      tasks: 'readwrite', slides: 'readwrite', meet: 'readwrite', contacts: 'readwrite',
    });
  });

  it('reads a read-only scope as read, and leaves out services with no scope', () => {
    const levels = levelsFromScopes([...BASE, `${G}gmail.readonly`, `${G}drive`]);
    expect(Object.fromEntries(levels)).toEqual({ gmail: 'read', drive: 'readwrite' });
  });

  it('reads gmail as full access when the filter scope was unticked but gmail.modify was granted', () => {
    // The #208 account: write access to mail, missing gmail.settings.basic.
    expect(levelsFromScopes([...BASE, `${G}gmail.modify`]).get('gmail')).toBe('readwrite');
  });

  it('does not read a read-only scope shared with the full set as write access', () => {
    // contacts.other.readonly and directory.readonly sit in both maps.
    const levels = levelsFromScopes([...BASE, `${G}contacts.readonly`, `${G}contacts.other.readonly`, `${G}directory.readonly`]);
    expect(levels.get('contacts')).toBe('read');
  });
});

describe('planGrant', () => {
  it('keeps every held service when the caller names one (#208)', () => {
    const plan = planGrant({ held: levelsFromScopes([...BASE, `${G}gmail.modify`, `${G}drive`, `${G}calendar`]), named: ['gmail'] });

    expect(sorted(plan.scopes)).toEqual(sorted([
      ...BASE, `${G}gmail.modify`, `${G}gmail.settings.basic`, `${G}drive`, `${G}calendar`,
    ]));
    expect(plan.kept).toEqual(['drive', 'calendar']);
    expect(plan.removed).toEqual([]);
  });

  it('adds a service the install does not hold', () => {
    const plan = planGrant({ held: levelsFromScopes([...BASE, `${G}drive`]), named: ['tasks'] });

    expect(sorted(plan.scopes)).toEqual(sorted([...BASE, `${G}drive`, `${G}tasks`]));
    expect(plan.added).toEqual(['tasks']);
    expect(plan.kept).toEqual(['drive']);
  });

  it('keeps an unnamed read-only service read-only when another is raised to full access', () => {
    const held = levelsFromScopes([...BASE, `${G}documents.readonly`, `${G}drive.readonly`, `${G}gmail.readonly`]);
    const plan = planGrant({ held, named: ['docs'], access: 'readwrite' });

    expect(sorted(plan.scopes)).toEqual(sorted([
      ...BASE, `${G}documents`, `${G}drive.readonly`, `${G}gmail.readonly`,
    ]));
    expect(Object.fromEntries(plan.levels)).toEqual({ docs: 'readwrite', drive: 'read', gmail: 'read' });
    expect(plan.levelChanged).toEqual(['docs']);
  });

  it('keeps an unnamed full-access service when another is lowered to read-only', () => {
    const held = levelsFromScopes([...BASE, `${G}calendar`, `${G}drive`]);
    const plan = planGrant({ held, named: ['calendar'], access: 'read' });

    expect(sorted(plan.scopes)).toEqual(sorted([...BASE, `${G}calendar.readonly`, `${G}drive`]));
    expect(plan.levelChanged).toEqual(['calendar']);
  });

  it('gives a named held service its own level when no access is asked for', () => {
    const held = levelsFromScopes([...BASE, `${G}drive.readonly`]);
    const plan = planGrant({ held, named: ['drive'], defaultAccess: 'readwrite' });

    expect(plan.scopes).toContain(`${G}drive.readonly`);
    expect(plan.scopes).not.toContain(`${G}drive`);
    expect(plan.levelChanged).toEqual([]);
  });

  it('gives a new service the default level when no access is asked for', () => {
    const plan = planGrant({ held: levelsFromScopes([...BASE, `${G}drive.readonly`]), named: ['tasks'], defaultAccess: 'read' });

    expect(plan.scopes).toContain(`${G}tasks.readonly`);
  });

  it('asks for exactly the named services with replace, and names what is removed', () => {
    const plan = planGrant({ held: levelsFromScopes([...BASE, `${G}gmail.modify`, `${G}drive`, `${G}calendar`]), named: ['gmail'], replace: true });

    expect(sorted(plan.scopes)).toEqual(sorted([...BASE, `${G}gmail.modify`, `${G}gmail.settings.basic`]));
    expect(plan.removed).toEqual(['drive', 'calendar']);
    expect(plan.kept).toEqual([]);
  });

  it('keeps an unnamed service at the scopes it holds, not the full set for its level', () => {
    // gmail.settings.basic and contacts.other.readonly were unticked or never granted. Asking
    // for them again would re-prompt the person, or, where another install holds them,
    // have Google grant them to this install without showing them.
    const held = [...BASE, `${G}gmail.modify`, `${G}contacts`];
    const plan = planGrant({ held: levelsFromScopes(held), heldScopes: held, named: ['drive'] });
    expect(sorted(plan.scopes)).toEqual(sorted([...BASE, `${G}gmail.modify`, `${G}contacts`, `${G}drive`]));
    expect(plan.kept).toEqual(['gmail', 'contacts']);
  });

  it('asks for the full set of a named service even when it is held with fewer scopes', () => {
    const held = [...BASE, `${G}gmail.modify`];
    const plan = planGrant({ held: levelsFromScopes(held), heldScopes: held, named: ['gmail'] });
    expect(sorted(plan.scopes)).toEqual(sorted([...BASE, `${G}gmail.modify`, `${G}gmail.settings.basic`]));
  });

  it('rejects an unknown service name', () => {
    expect(() => planGrant({ held: new Map(), named: ['gmial'] })).toThrow("Unknown service: 'gmial'");
  });
});
