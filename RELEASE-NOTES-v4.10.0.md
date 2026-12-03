# v4.10.0

## Read this first: Google's terms for AI tools

On 2026-11-24 Google published the Workspace AI Tools Addendum and new API usage tiers. They reach any tool driven by an AI agent that accesses Workspace, including this server. The README's [Google's terms for AI tools](README.md#googles-terms-for-ai-tools) section quotes the terms, links Google's pages and says how the project reads them; [ADR-204](docs/architecture/auth/ADR-204-googles-terms-for-ai-tools-november-2026.md) holds the detail. Whether to run the server under those terms is your decision. The server still calls Google's REST APIs directly, as before.

## Changes you will notice

### 📅 Calendar writes email guests by default

`create`, `quickAdd`, `update` and `delete` on `manage_calendar` take a `sendUpdates` parameter (`all`, `externalOnly`, `none`). It defaults to `all`, so guests now get the invitation, update or cancellation; before, the Calendar API emailed nobody and the tool still reported success. Pass `sendUpdates: 'none'` to change an event quietly. `manage_drive` `share` gains `notify` (default `false`) to email the person a file is shared with. (#230, thanks @sepehr9000)

Under the `draft-only-email` safety policy, calendar writes email nobody unless asked, an explicit `all` or `externalOnly` is refused, and a share with `notify: true` is refused. The response says when guests were not emailed.

### 🔌 Removing an account disconnects it

`manage_accounts` `remove` revokes the account's access at Google, then deletes the credential, the registry entry, the cached token, the account's scratchpads and its workspace folder. If Google cannot be reached, removal still finishes locally and the response says where to revoke by hand. A credential left without a registry entry can now be removed too. ([ADR-205](docs/architecture/auth/ADR-205-removing-an-account-disconnects-it.md), #241)

When Google refuses an account's token, for example after the weekly expiry of an OAuth app in Testing mode, the server drops the dead token but keeps a record of the account's access level. `list` and `status` show the account as needing re-authentication, and `authenticate` with that account's `email` asks for the same access level again, so a read-only account stays read-only.

### 📁 Each account has its own workspace folder

Attachments, archived messages, Drive downloads and exports, and scratchpad imports land in `<workspace>/<account>/`, created readable by you alone (mode 0700). Removing an account deletes its folder. Files written by earlier releases stay at the top of the workspace, because nothing records which account they came from; reads fall back to them, `manage_workspace list` counts them, and you can move or delete them. ([ADR-206](docs/architecture/auth/ADR-206-each-account-s-workspace-files-live-in-its-own-folder.md), #247)

`manage_workspace` takes `email` for an account's folder: required for `write`, `move`, `mkdir`, `compress` and `decompress`, optional for `read`, `list` and `delete`. It must name a registered account. If the workspace folder is readable by other local users, the server says so once at startup; it does not change the folder's permissions.

### 🔇 Logs carry no tool arguments

The stderr line for each tool call names the tool and its operation. It used to include the first 200 characters of the arguments, which could carry email bodies and recipients into an MCP client's log files. The opt-in `audit` safety policy still logs write arguments in full, by design.

## Fixes

- Meet: every list operation pages, a transcript that is still processing says so instead of looking complete, and the Docs and Drive destinations show (#229, thanks @zerone0x; closes #211).
- Scratchpad email and doc imports refuse an invalid workspace before writing anything (#237, thanks @hohguy; closes #236).
- The session context no longer shows "0 unread" when it could not read the count.
- A corrupt credential file no longer puts a fragment of its text on stderr (#244; closes #243).
- `server.json` uses the MCP Registry schema's `isRequired` and `isSecret`, and the release pins the `mcpb` CLI (#239).

## For contributors

AGENTS.md now holds the working loop, the gate (`make check`) and the project's rules, and CLAUDE.md points to it. CONTRIBUTING.md says what judges a change and what a pull request carries, and the PR template asks about Google-side effects (#246). CI checks that relative Markdown links resolve (#234), and the setup steps build without Docker and use a Desktop app OAuth client (#233, #235; closes #224, #231, #232). Thanks @hohguy.

## Upgrading

No re-consent is needed: no scopes changed. Run `manage_accounts list` after upgrading; an account whose token expired shows as needing re-authentication.
