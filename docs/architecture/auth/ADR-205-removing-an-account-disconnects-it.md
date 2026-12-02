---
contract: adr/v1
kind: decision
verb: change
capability: [accounts, runtime]
basis:
  - upstream: 'Google Workspace AI Tools Addendum (2026-11-24): an AI tool may not retain "any user data obtained via GWS Access Tools … after you have disconnected the GWS Access Tool or revoked its access"'
  - upstream: Google's OAuth revocation endpoint (POST https://oauth2.googleapis.com/revoke, form field token) revokes a refresh token and the grant behind it; the token endpoint answers a revoked or expired refresh token with HTTP 400 and error invalid_grant
  - evidence: 'Before this record, manage_accounts remove deleted the accounts.json entry and the credential file only. It made no call to Google, left the cached access token usable for up to an hour, left scratchpads bound to the account, the session tracker state and the account-list cache in memory, and refused with "not found" a credential file whose account had no registry entry'
  - evidence: The server logged the first 200 characters of every tool call's JSON arguments to stderr, which carry email bodies, recipients, search queries and scratchpad text
  - precedent: ADR-200
  - precedent: ADR-201
agent:
  name: claude-code
  model: claude-opus-5-5
status: proposed
date: 2026-12-02
deciders:
  - aaronsb
related:
  - ADR-200
  - ADR-201
  - ADR-202
  - ADR-301
---

# ADR-205: Removing an account disconnects it

## Summary

- **Decided:** `manage_accounts remove` is a full disconnect. The server revokes the account's refresh token at Google, then clears every trace of the account it holds locally: the credential file, the registry entry, the cached access token, scratchpads bound to the account, the session tracker's state and the cached account list. When Google answers a token refresh with `invalid_grant`, the server treats the account as disconnected from Google's side and clears the same in-memory state and the credential file, but keeps the registry entry so the account shows as needing re-authentication. Tool-call logging names the tool and its operation and never copies argument contents.
- **Trades away:** A removed account cannot be restored without going through Google's consent screen again, and a transient `invalid_grant` (for example during a clock-skew incident) costs the user a re-authentication. The stderr log no longer shows what arguments a call carried, so debugging a bad call takes the opt-in `audit` policy or a reproduction.
- **One-way?** No. The code change is reversible in one session. Each individual removal is one-way for the user: the grant is gone at Google.
- **Probes:** *Confident:* removal should finish locally even when Google cannot be reached, and say plainly that the grant may still be live and where to revoke it by hand. *Not confident:* that deleting the credential on `invalid_grant`, rather than only marking it dead, is what the operator wants for an account whose token merely expired (as with an OAuth app in Google's testing mode, whose refresh tokens expire after seven days).
- **Inversion:** Between removal as bookkeeping (forget the account in our files) and removal as a remote operation that must succeed at Google before anything local changes. The decision sits between them: ask Google first, but never let Google's answer keep data on this machine.

## Context

The Workspace AI Tools Addendum that Google published on 2026-11-24 says an AI tool must not retain user data obtained through Workspace access "after you have disconnected the GWS Access Tool or revoked its access". For this server, the access tool is the OAuth grant an account holds, and there are two ways it ends: the user removes the account through `manage_accounts remove`, or the user (or an administrator, or Google itself) revokes the grant on Google's side.

Before this record, removal deleted two files and nothing else. The grant stayed live at Google. The access token the token service caches for about an hour (ADR-201) kept working for any call that named the account, because the call-time safety check deliberately allows a call it cannot check when the credential is missing (ADR-202). Scratchpads that hold imported documents for the account stayed in memory, as did the session tracker's inbox counts and next-event title and the cached list of account addresses that appears in every response footer. A credential file with no matching registry entry could not be removed at all.

A revocation from Google's side was noticed only as a failed refresh. The server dropped the cached token and left the dead credential file and every other piece of in-memory state in place.

The server also wrote the first 200 characters of each tool call's arguments to stderr. Those arguments routinely carry message bodies, recipient addresses, search queries and document text, and stderr ends up in MCP host logs the user does not think of as holding their mail.

## Decision

### 1. Removal revokes, then clears everything local

`manage_accounts remove` runs one removal path, in this order:

1. Read the stored refresh token, if a credential exists, and POST it to Google's revocation endpoint (`https://oauth2.googleapis.com/revoke`, form-encoded `token=`). The token is never logged.
2. Delete the registry entry from `accounts.json`, if there is one.
3. Delete the credential file, if there is one.
4. Clear the in-memory state for the account. Each owner clears its own: the token service drops the cached access token and any refresh in flight, so a refresh that finishes after removal does not repopulate the cache; the scratchpad manager discards every scratchpad whose live binding names the account; the session tracker forgets the account's counts and next event; and the session context drops its cached account list.

Steps 2 to 4 run whatever step 1 returns. When revocation fails (Google is unreachable, or Google reports the token already invalid), the local removal still completes, and the tool response says that revocation did not go through, why, and that the user can revoke the app by hand at https://myaccount.google.com/permissions. The response also lists what was cleared locally.

Removal succeeds when the address has either a registry entry or a credential file, so an orphaned credential can be removed. It fails as "not found" only when the server holds neither.

### 2. invalid_grant means Google disconnected the account

When the token endpoint answers a refresh with `invalid_grant`, the token service deletes the credential file (only if it still holds the refresh token that failed, so a re-authentication that finished in the meantime is not undone) and then runs the same in-memory clearing as step 4 above. The registry entry stays. The account then reads as registered but not authenticated: `list` marks it as needing re-authentication, `status` says there is no stored credential, and a tool call that names it fails with a message that says to run `manage_accounts authenticate`.

### 3. Tool-call logs carry no argument contents

The per-call stderr line names the tool and, when the call has one, the value of its `operation` argument, and nothing else from the arguments. An `operation` value that does not look like an operation name is not echoed. The opt-in `audit` safety policy keeps logging the parameters of write operations: an operator turns it on deliberately to see what an agent does, and that is a choice about their own logs.

### Out of scope

Files the server writes to the workspace directory (downloads, exports, attachments) are not removed here, because the workspace is shared across accounts and nothing records which account a file came from. A following change gives each account its own workspace folder, and removal deletes that folder.

Scratchpads that hold imported content without a live binding (imports from email, sheets, Drive files and Meet transcripts) do not record which account the content came from, so removal cannot find them. Recording the source account at import time belongs with that same follow-up. These scratchpads still expire through the scratchpad manager's existing age limit.

## Consequences

### Positive

- Removing an account ends the grant at Google and leaves nothing for the account on this machine except workspace files, which the follow-up covers.
- A revocation the user makes in their Google account settings is honored the next time the server tries to refresh the token, without the user having to tell the server.
- Logs no longer hold message bodies or queries.

### Negative

- A removal made while offline leaves the grant live at Google, and only the tool response says so. The user has to act on it.
- An account whose refresh token merely expired loses its credential file and has to be re-authenticated, where before the file sat dead on disk.

### Neutral

- Each in-memory owner (token service, scratchpad manager, session tracker, session context) exposes one method that forgets an account, and the removal path in the server calls them. A new cache that holds per-account data adds itself to that path.
- The session tracker's background polling is unchanged apart from forgetting the removed account.

## Alternatives Considered

- **Refuse to remove locally when revocation fails.** This would keep the grant and the data in step, but it holds the user's data hostage to network conditions and to a token Google already considers dead. Rejected: the Addendum is about what the tool retains, and the local side is the part the server controls.
- **Revoke from the client with the access token instead of the refresh token.** Revoking an access token that has a refresh token revokes both, but the cached access token may be absent or expired. The refresh token is always on disk while the account is connected. Rejected as less reliable.
- **On invalid_grant, also delete the registry entry.** That makes a revoked account vanish from `list`, so the user cannot tell that something happened or which account to re-authenticate. Rejected: the registry entry holds only the address, category and description the user typed, not data obtained from Google.
- **Keep logging arguments, but redact known sensitive keys.** Any list of keys misses the next one added. Rejected in favor of naming only the tool and operation.
