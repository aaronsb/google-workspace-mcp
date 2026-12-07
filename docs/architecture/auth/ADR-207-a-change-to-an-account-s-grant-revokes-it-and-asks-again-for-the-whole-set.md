---
contract: adr/v1
kind: decision
verb: change
capability: accounts
basis:
  - evidence: '#208: a blocked createFilter suggested re-authorizing with services gmail only, on an account holding 11 scopes across seven services; following it as written would have left a gmail-only credential'
  - precedent: ADR-202
  - precedent: ADR-205
  - operator: aaronsb
    level: directed
    said: "scopes should probably add to the existing grant by default"
    via: session with the maintainer, 2026-12-07
  - operator: aaronsb
    level: directed
    said: "I think that it's up to the user to decide to allow the grats in the oauth screen. each and every permission is enumerated. … the actual action of the grant is outside the reach of the agent, the user must furnish the oauth screen to access it and grant the addtional rights"
    via: session with the maintainer, 2026-12-07
  - operator: aaronsb
    level: directed
    said: "maybe on any change to grant, we revoke everything and start clean?"
    via: session with the maintainer, 2026-12-07
  - evidence: '`reauthWithServices` (src/accounts/auth.ts) requests only the services named and does not set include_granted_scopes, so a `scopes` call naming one service replaces a broad credential with a one-service token. `authenticateAndAddAccount` (src/accounts/registry.ts) overwrites an existing account''s credential and revokes nothing, so a read-only re-authorization leaves any write scopes the account granted earlier in Google''s grant.'
  - evidence: 'Measured 2026-12-07 on a consumer Gmail account holding 16 scopes, with a script that called the server''s own OAuth code: (1) a gmail-only consent returned a token with 4 scopes, while the account''s existing token still refreshed with all 16, so the narrower consent removed nothing from Google''s grant; (2) the consent screen for that request listed no permissions, only "Suite-RPA already has some access" and Continue, because gmail was already granted; (3) revoking only the new 4-scope token made the existing 16-scope token fail with invalid_grant, so revoking any token ends the whole grant; (4) after the revoke, the consent screen listed all 14 permissions, each with its own checkbox, and the account was restored with all 16 scopes.'
agent:
  name: claude-code
  model: claude-opus-5-5
considered:
  - operator: aaronsb
    said: "it seems like we should make it so the user is in control of deciding to alter the level of rights, not the agent"
    via: session with the maintainer, 2026-12-07
status: proposed
date: 2026-12-07
deciders:
  - aaronsb
related:
  - ADR-201
  - ADR-202
  - ADR-203
  - ADR-205
---

# ADR-207: A change to an account's grant revokes it and asks again for the whole set

## Summary

- **Decided:** Google's consent screen is where the person decides what an account may do, and the server never makes a change that screen cannot show. Any change to the grant of an account the server already holds (`scopes`, or `authenticate` naming that account) first revokes the account's grant at Google, then asks for the whole intended set. `scopes` keeps the services the account holds unless the caller passes `replace: true`, so the intended set is the held services plus the named ones; with `replace: true` it is exactly the named ones. Services the caller does not name keep the access level they have.
- **Trades away:** Every grant change shows the person the full consent screen, not just the addition. A change the person cancels leaves the account disconnected rather than unchanged. Revoking ends every token the same OAuth client holds for that Google account, so another install sharing the client (a second machine, an old Desktop bundle) must re-authorize.
- **One-way?** No. It changes how the server builds and replaces credentials; nothing on disk or at Google is converted. Reverting restores today's behaviour for the next grant change.
- **Probes:** *Confident:* an addition the person approves on the consent screen is the person's decision, and needs no other gate. *Not confident:* that the cost to people who share one OAuth client across installs is small enough to accept without a way to opt out.
- **Inversion:** Between letting the agent's request define the grant (today: whatever was asked for last replaces everything) and taking grant changes away from the agent (a separate interface only the person uses). The decision sits between them: the agent may ask for any grant, the consent screen is the only place it can be given, and the screen always shows the whole of it.

## Context

The person decides which services each Google account covers and whether it is read-only. They decide it on Google's consent screen, which lists every permission and lets them untick any of them; the server stores what Google actually granted, and the call-time policy enforces it (ADR-202). The agent can ask for a grant but cannot give itself one.

The consent screen shows what is being granted, and only what has not been granted before. When every permission in a request is already in the grant, the screen lists none of them: it says the app "already has some access" and offers Continue. It never shows what is being lost. Three things the server does today change an account in ways the screen cannot show:

- **A narrower request replaces a broader credential.** A blocked write tells the agent to re-authorize with the one service it needs (#208). `scopes` asks for that service alone, Google returns a token covering only it, and the server overwrites the credential, so the account silently loses every other service. Google's grant still holds them; the server threw away the token that used them.
- **A level change sweeps services the caller did not name.** `scopes` takes one access level for the whole request, so asking for write access to one service on a read-only account would have to widen or narrow the rest.
- **Read-only is a property of the token, not the grant.** Google keeps every scope ever granted to an OAuth client until it is revoked. Re-authorizing an account read-only gives a read-only token, but the write scopes granted earlier stay in Google's grant; a later request with `include_granted_scopes=true`, or any other path that picks up the cumulative grant, would bring them back without the person being asked.

## Decision

### 1. The consent screen is the control

A grant change is the person's decision, made on Google's consent screen. The server adds no confirmation step of its own for additions, including raising a service from read-only to full access: the screen lists the permission and the person approves or unticks it. The server's duty is that the screen always shows the whole grant the account will hold, and that nothing the account holds changes without appearing there.

### 2. Revoke, then ask for the whole set

When the server already holds a credential for the account being changed, the change runs in this order:

1. Work out the intended set (section 3).
2. Revoke the stored grant at Google, and replace the credential with the disconnected record ADR-205 defines, which keeps the account's level and scopes.
3. Run the consent flow for the intended set. With nothing granted, Google lists every permission the account will hold.
4. On success, store the new credential and delete the disconnected record. If the person cancels, declines or the flow times out, the account stays disconnected, and the response says so and gives the call that reconnects it at the level it had.

The revoke comes first because revoking any token ends the whole grant, including a token issued after it. Revoking also makes the consent screen list every permission again, each with its own checkbox; against a standing grant it lists only the permissions not granted before.

### 3. The intended set

- `scopes` without `replace` asks for the services the account holds, read from its granted scopes, plus the services named.
- `scopes` with `replace: true` asks for exactly the services named. The response names every service the account loses, because the consent screen cannot.
- A service the caller names gets the access level the caller asks for. A service the caller does not name keeps the level it has, read from its granted scopes. An account can therefore be read-only for some services and full access for others; `status` describes the level per service.
- An account whose credential records no scopes (written before ADR-201 added them) has no known held set. `scopes` without `replace` is refused for it, with the call that names the services explicitly.

### 4. Which `authenticate` calls count

`authenticate` naming an account the server holds is a grant change, and runs as section 2. `authenticate` without an account, or naming one the server does not hold, adds an account and revokes nothing. If the person signs in, on the consent screen, as an account the server already holds, the new token is revoked and the response asks for the call again with that account named, so the old grant is never left behind a new credential.

### 5. The refusal hint

The safety policy's refusal (ADR-202) keeps naming the `scopes` call for the one service an operation needs. Under section 3 that call keeps everything the account holds, so following it can no longer narrow the account.

## Consequences

### Positive

- What Google has granted, what the server's token can do and what the person last approved are the same set.
- Following the server's own advice cannot narrow an account (#208).
- Read-only is real at Google: nothing granted earlier can return.
- Narrowing with `replace: true` removes the services from Google's grant, so the person's Google permissions page agrees with the server.

### Negative

- Every grant change shows the full consent screen.
- A cancelled change leaves the account disconnected until the person reconnects it.
- Other installs that share the OAuth client lose their tokens on every grant change and must re-authorize.
- Calls using the account fail while the consent flow is open.
- The single `access` field on a credential no longer describes a mixed account; `status` and the stored-level default (ADR-205) read the level per service.

### Neutral

- ADR-203's proposed `accounts.widen` rule would sit in front of section 2 unchanged: a blocked widening never reaches the revoke.
- #209 (authorizing over SSH) gets no worse: a grant change still needs the person at a browser, as it does today.

## Alternatives Considered

- **Keep the held services in the request, without revoking.** Fixes #208, but read-only stays a property of the token: write scopes granted earlier remain in Google's grant, and the person's permissions page disagrees with the server.
- **Incremental authorization (`include_granted_scopes=true`).** Matches Google's cumulative model and can never lose a service, but returns every scope ever granted, so an account re-authorized read-only gets its old write access back without being asked. Rejected unless grants are revoked first, which is this decision.
- **A confirmation page served by the server before Google's consent screen.** Would let the server name losses and level changes in its own words. Rejected because the consent screen already lists every permission, and under section 3 nothing is lost that the caller did not name.
- **Refuse level changes from agent calls.** Rejected: the person approves the level on the consent screen, so the refusal would block the person's own decision.
- **Take grant changes out of the agent's tools entirely.** Rejected for now: people using Claude Desktop may have no other interface, and the consent screen already keeps the grant out of the agent's reach.
