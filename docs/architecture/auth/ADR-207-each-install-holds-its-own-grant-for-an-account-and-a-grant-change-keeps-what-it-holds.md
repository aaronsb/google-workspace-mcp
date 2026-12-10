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
    said: "two different machines (a desktop and a laptop I own, for example) could have different rights granted at different times, (perhaps one is read only and the other is read write for example). a new right needed on one machine would not invalidate or alter the ability for the other machine to continue to perform it's work. that means an agent on each machine is independently using the rights granted"
    via: session with the maintainer, 2026-12-07
  - evidence: '`reauthWithServices` (src/accounts/auth.ts) requests only the services named and does not set include_granted_scopes, so a `scopes` call naming one service replaces a broad credential with a one-service token. `authenticateAndAddAccount` (src/accounts/registry.ts) overwrites an existing account''s credential the same way.'
  - evidence: 'Measured 2026-12-07 on a consumer Gmail account holding 16 scopes, with a script that called the server''s own OAuth code: (1) a gmail-only consent returned a token with 4 scopes, while the account''s existing token still refreshed with all 16, so two tokens for one account and one OAuth client coexist with different scopes, and a narrower consent removes nothing from Google''s grant; (2) the consent screen for that request listed no permissions, only "Suite-RPA already has some access" and Continue, because gmail was already granted; (3) revoking only the new 4-scope token made the existing 16-scope token fail with invalid_grant, so revoking any token ends the whole grant and every token under it; (4) after the revoke, the consent screen listed all 14 permissions, each with its own checkbox, and the account was restored with all 16 scopes.'
agent:
  name: claude-code
  model: claude-opus-5-5
considered:
  - operator: aaronsb
    said: "it seems like we should make it so the user is in control of deciding to alter the level of rights, not the agent"
    via: session with the maintainer, 2026-12-07
  - operator: aaronsb
    said: "maybe on any change to grant, we revoke everything and start clean?"
    via: session with the maintainer, 2026-12-07
  - operator: aaronsb
    said: "Acceptable, document it [revoking ends the tokens of other installs sharing the OAuth client; no opt-out]"
    via: option chosen in the question tool on the earlier revoke-and-re-consent draft, session with the maintainer, 2026-12-07
  - operator: aaronsb
    said: "Accept and build"
    via: option chosen in the question tool on the earlier revoke-and-re-consent draft, session with the maintainer, 2026-12-07
  - operator: aaronsb
    said: "if I have two different machines runnning independently yet accessing the same account, they could have different account grants and co exist"
    via: session with the maintainer, 2026-12-07
  - operator: aaronsb
    said: "ok. let's rewrite."
    via: session with the maintainer, 2026-12-07
    covers: [independent-installs, inversion]
status: accepted
date: 2026-12-07
deciders:
  - aaronsb
related:
  - ADR-201
  - ADR-202
  - ADR-203
  - ADR-205
---

# ADR-207: Each install holds its own grant for an account, and a grant change keeps what it holds

## Summary

- **Decided:** Each install of the server holds its own token for an account, and that token is the install's grant. A grant change on one install never revokes, so it never touches another install's token. `scopes` asks for the services this install's token holds plus the services named; `replace: true` asks for exactly the services named and narrows this install's token only. A service the caller does not name keeps the scopes it holds. The server never requests `include_granted_scopes`. Google's consent screen stays the place where the person approves what an install may do.
- **Trades away:** Google's grant for an account is the union of every install's tokens, so narrowing on one install does not remove anything from it, and the person's Google permissions page can list more than any one install uses. A permission another install already holds is not listed again on this install's consent screen: the person approves it with Continue, without seeing it named.
- **One-way?** No. It changes how the server builds and replaces one install's credential; nothing on disk or at Google is converted.
- **Probes:** *Confident (independent-installs):* a right added on one machine must not change what another machine can do. *Not confident (unlisted-permission):* that approving a permission another install already holds, with Continue and without seeing it named, is acceptable.
- **Inversion:** Between one grant shared by every install (a change anywhere applies everywhere: revoke, then consent again) and a grant per install (each install changes its own token, and Google's grant accumulates). The decision is a grant per install.

## Context

The person decides which services an account covers and whether it is read-only. They decide it on Google's consent screen, which lists the permissions being granted and lets them untick any of them; the server stores what Google actually granted, and the call-time policy enforces it (ADR-202). The agent can ask for a grant but cannot give itself one.

One OAuth client serves every install a person runs: a desktop and a laptop, Claude Code and Claude Desktop. Each install that authorizes an account gets its own refresh token, with its own scopes, and the tokens coexist. One install can be read-only while another has full access, and each install's agent works with the rights that install was granted. Google's grant for the account is the union of them all, and revoking any token ends the grant and every token under it.

Today a grant change replaces the install's token with whatever was last asked for. A blocked write tells the agent to re-authorize with the one service it needs (#208), `scopes` asks for that service alone, and the install loses every other service. Google's grant still holds them; the server overwrote the token that used them. The consent screen cannot catch this: it shows only permissions not granted before, and never shows what is being lost.

## Decision

### 1. The consent screen is the control

A grant change is the person's decision, made on Google's consent screen. The server adds no confirmation step of its own, including for raising a service from read-only to full access. The server's duty is that a grant change never takes away anything the caller did not name.

### 2. Each install's token is its grant

- A grant change (`scopes`, or `authenticate` for an account this install holds) never revokes. Revoking would end every other install's token for the account.
- The server never sets `include_granted_scopes`. It would fold every other install's scopes into this install's token, so a read-only install could inherit another install's write access.
- `remove` still revokes at Google, as ADR-205 decides, and so ends the account's tokens on every install. That is the one operation that acts on the account as a whole.

### 3. The request

- `scopes` without `replace` asks for the services this install's token holds, read from its granted scopes, plus the services named.
- `scopes` with `replace: true` asks for exactly the services named. The response names every service this install loses, because the consent screen cannot.
- A service the caller names gets the access level the caller asks for, with that level's full scope set. A service the caller does not name keeps exactly the scopes it holds, not the full set for its level: asking for the full set would re-request a permission the person unticked, which Google grants without listing it when another install holds it. An install can therefore be read-only for some services and full access for others; `status` describes the level per service.
- An install whose credential records no scopes (written before ADR-201 added them), or cannot be read, has no known held set. `scopes` without `replace` is refused for it, with the call that names the services explicitly; the refusal names the kind of read failure and never the file's text. With `replace`, the response says that what the install held before is unknown.
- Addresses are matched to the stored account without regard to case, so a change spelled differently still finds what the install holds.
- The response reports what Google granted, which can be less than was asked when the person unticks a permission, and names each service granted below what was asked.

### 4. `authenticate`

`authenticate` for an account this install holds builds its request the way section 3 does, and is refused the same way when the credential has no known held set. A disconnected account counts as held: its record keeps the granted scopes, so it is asked for again service by service, at the level each had (ADR-205). With no services named, `authenticate` names none, so it asks for exactly what the install holds; with `access` and no services, it asks for every held service at that level. `authenticate` without an account, or for an account this install does not hold, adds the account.

Which account is authorized is decided on the consent screen, and a token for the wrong account is discarded, not revoked, with the stored credential left as it was. A grant change was built from what this install holds for one account, so a token for any other account is discarded. When adding an account, a token for an account this install already holds, under any spelling of its address, is discarded if saving it would change any service's level, a raise included; the response names the `authenticate` call that reconnects it as it is and the `scopes` call that changes it on purpose. The token is also discarded when the stored credential has no known held set, and that response names the `scopes` call with `replace: true`. A reconnect of an install that holds no service, with none named, is refused before the browser opens, because Google refuses a request for nothing.

### 5. The refusal hint

The safety policy's refusal (ADR-202) keeps naming the `scopes` call for the one service an operation needs. Under section 3 that call keeps everything this install holds.

## Consequences

### Positive

- A right added on one machine leaves every other machine's rights as they were.
- Following the server's own advice cannot narrow an install (#208).
- An install that the person kept read-only stays read-only, whatever other installs hold.

### Negative

- Narrowing with `replace: true` narrows one install; Google's grant and the person's permissions page keep what other installs, or earlier tokens, were granted. Only revocation (`remove`, or the person's Google Account page) shrinks it, and that ends every install's token.
- A permission another install already holds is approved on this install with Continue, without being listed.
- The single `access` field on a credential no longer describes a mixed install; `status`, the account list and the reconnect after a refusal (ADR-205) read the level per service from the granted scopes.

### Neutral

- ADR-203's proposed `accounts.widen` rule would sit in front of a grant change unchanged.
- #209 (authorizing over SSH) is unchanged: a grant change still needs the person at a browser.

## Alternatives Considered

- **Revoke, then consent again, on every grant change.** The consent screen would list every permission each time, and Google's grant would equal one token. Accepted earlier on 2026-12-07 and reversed the same day, before it shipped: it ends every other install's token on each change, which breaks two machines using one account with different rights.
- **Revoke only when a change removes a service or lowers a level.** Additions would leave other installs alone, but each removal would still end every other install's token.
- **Incremental authorization (`include_granted_scopes=true`).** Can never lose a service, but returns every scope granted to any install, so a read-only install gets another install's write access without being asked.
- **A confirmation page served by the server before Google's consent screen.** Would let the server name losses in its own words. Rejected because under section 3 nothing is lost that the caller did not name, and the consent screen already gates every addition.
- **Refuse level changes from agent calls.** Rejected: the person approves the level on the consent screen, so the refusal would block the person's own decision.
- **Take grant changes out of the agent's tools entirely.** Rejected for now: people using Claude Desktop may have no other interface, and the consent screen already keeps the grant out of the agent's reach.
