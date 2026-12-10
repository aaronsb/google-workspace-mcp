/**
 * What a grant change asks Google for (ADR-207).
 *
 * Each install of the server holds its own token for an account, and that token is the
 * install's grant. Another install may hold a different token for the same account, with
 * different services or levels, and the two must not disturb each other. So a change
 * never revokes and never folds in what other installs were granted
 * (`include_granted_scopes`); it builds the whole set this install should hold and asks
 * for exactly that.
 *
 * Google's consent screen shows only permissions not granted before, and never what is
 * being lost. A change therefore keeps every service this install holds unless the caller
 * says `replace`, and a service the caller does not name keeps the scopes it holds: not
 * the full set for its level, which could ask again for a permission the person unticked,
 * and which Google would grant silently when another install already holds it. Nothing
 * appears or disappears that the caller did not name.
 */
import { SERVICE_SCOPE_MAP, anyScopesFor, scopesForServices, writeScopesFor, type AccessLevel } from './oauth.js';

/** Service name → the level an install holds it at. Services it does not hold are absent. */
export type ServiceLevels = Map<string, AccessLevel>;

/**
 * The level each service is held at, read from granted scopes.
 *
 * A service is full access when any of its write scopes was granted, read-only when only
 * read scopes were, and absent when none were. Reading the level from what Google granted,
 * not from the level last asked for, keeps it right when the person unticked a permission
 * on the consent screen, and for an install that holds different levels per service.
 */
export function levelsFromScopes(scopes: string[]): ServiceLevels {
  const granted = new Set(scopes);
  const levels: ServiceLevels = new Map();
  for (const service of Object.keys(SERVICE_SCOPE_MAP)) {
    if (writeScopesFor(service).some((s) => granted.has(s))) levels.set(service, 'readwrite');
    else if (anyScopesFor(service).some((s) => granted.has(s))) levels.set(service, 'read');
  }
  return levels;
}

export interface GrantRequest {
  /** What this install's token holds now; empty for an install that holds no token. */
  held: ServiceLevels;
  /**
   * The scopes `held` was read from. A service the caller does not name keeps exactly
   * these; without them it is asked for the full set of its level.
   */
  heldScopes?: string[];
  /** The services the caller named, lowercased. */
  named: string[];
  /** The level the caller asked for, applied to every named service. */
  access?: AccessLevel;
  /** The level for a named service the install does not hold, when `access` is absent. */
  defaultAccess?: AccessLevel;
  /** Ask for exactly the named services, dropping the rest. */
  replace?: boolean;
}

export interface GrantPlan {
  /** The level of every service the install will hold, in the order they were planned. */
  levels: ServiceLevels;
  /** The scopes to request: the whole set, base scopes included. */
  scopes: string[];
  /** Services asked for read-only that Google can only grant with write access (ADR-202). */
  stillAllowWrites: string[];
  /** Named services the install did not hold. */
  added: string[];
  /** Held services the caller did not name, carried over at their level. */
  kept: string[];
  /** Held services the plan drops; only `replace` drops any. */
  removed: string[];
  /** Named services the install holds at a different level from the one planned. */
  levelChanged: string[];
}

export function planGrant(req: GrantRequest): GrantPlan {
  const named = [...new Set(req.named)];
  for (const service of named) {
    // scopesForServices names the known services in its error.
    if (!SERVICE_SCOPE_MAP[service]) scopesForServices(service);
  }

  const levels: ServiceLevels = new Map();
  for (const service of named) {
    levels.set(service, req.access ?? req.held.get(service) ?? req.defaultAccess ?? 'readwrite');
  }
  const kept: string[] = [];
  if (!req.replace) {
    for (const [service, level] of req.held) {
      if (levels.has(service)) continue;
      levels.set(service, level);
      kept.push(service);
    }
  }

  const heldScopes = new Set(req.heldScopes ?? []);
  const scopes = new Set<string>();
  const stillAllowWrites: string[] = [];
  for (const [service, level] of levels) {
    const resolved = scopesForServices(service, level);
    stillAllowWrites.push(...resolved.stillAllowWrites);
    const keepAsHeld = kept.includes(service)
      ? anyScopesFor(service).filter((scope) => heldScopes.has(scope))
      : [];
    if (keepAsHeld.length > 0) {
      // scopesForServices adds the base scopes; a kept service adds only its own.
      for (const scope of scopesForServices('', level).scopes) scopes.add(scope);
      for (const scope of keepAsHeld) scopes.add(scope);
    } else {
      for (const scope of resolved.scopes) scopes.add(scope);
    }
  }

  return {
    levels,
    scopes: [...scopes],
    stillAllowWrites,
    added: named.filter((s) => !req.held.has(s)),
    kept,
    removed: [...req.held.keys()].filter((s) => !levels.has(s)),
    levelChanged: named.filter((s) => req.held.has(s) && req.held.get(s) !== levels.get(s)),
  };
}

/**
 * The single level a credential records for a plan: read-only if any service is, and the
 * services that can still write beside it. A mixed install is described in full by its
 * granted scopes; this keeps the stored level from claiming full access for an install
 * that holds a read-only service.
 */
export function storedLevelFor(plan: GrantPlan): { access: AccessLevel; stillAllowWrites: string[] } {
  const values = [...plan.levels.values()];
  if (values.length > 0 && values.every((l) => l === 'readwrite')) return { access: 'readwrite', stillAllowWrites: [] };
  const writable = [...plan.levels].filter(([, l]) => l === 'readwrite').map(([s]) => s);
  return { access: 'read', stillAllowWrites: [...new Set([...writable, ...plan.stillAllowWrites])] };
}
