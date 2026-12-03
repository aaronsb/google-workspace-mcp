---
contract: adr/v1
kind: decision
verb: change
capability: [accounts, scratchpad]
basis:
  - upstream: 'Google Workspace AI Tools Addendum (2026-11-24), item 2(d), recorded in ADR-204: an AI tool may not "Retain any user data obtained via GWS Access Tools … after you have disconnected the GWS Access Tool or revoked its access"'
  - precedent: ADR-205
  - operator: aaronsb
    level: directed
    said: "give each account its own folder"
    via: decision relayed to the implementing session, 2026-12-02
    paraphrase: true
  - operator: aaronsb
    level: guided
    said: "the server's model is one local user who may have several Google accounts"
    via: note relayed with the decision, 2026-12-02
    paraphrase: true
  - evidence: 'Before this record, every file the server wrote to the workspace (Gmail attachments and archived messages, Drive downloads and exports, scratchpad imports and sends, manage_workspace writes) went into one flat folder, created mode 0755, and nothing recorded which account a file came from. Scratchpads filled by an email, sheet, Drive or Meet import recorded no account, and discarding a scratchpad left the files its import wrote'
agent:
  name: claude-code
  model: claude-opus-5-5
considered:
  - operator: aaronsb
    said: "let's give each account it's own folder. it's likely that we're still assuming that our mcp server runs in one /user/ context that might have multiple accounts."
    via: session with the maintainer, 2026-12-02
status: accepted
date: 2026-12-02
deciders:
  - aaronsb
related:
  - ADR-204
  - ADR-205
  - ADR-301
---

# ADR-206: Each account's workspace files live in its own folder

## Summary

- **Decided:** Every file the server writes to the workspace for an account goes under `<workspace root>/<account slug>/`, where the slug is the one the credential file is named by. Folders are kept only for registered accounts, named from the address as the registry spells it. Account folders are created mode 0700, and so is the workspace root when the server creates it. A tool that reads a workspace file by name looks in the calling account's folder; if the name is not there, it may fall back to a file of that name left at the root by an earlier release. No file name, in any case, crosses into another account's folder; a call that names another account explicitly acts as that account, as every Gmail and Drive call does. Removing an account deletes its folder. Scratchpad imports record the account they came from, so removal discards them, and discarding a scratchpad deletes the attachment and image files its imports wrote. Files written before this release stay at the root, listed by `manage_workspace` as pre-dating per-account folders, for the user to keep or delete.
- **Trades away:** A file one account downloaded cannot be attached or uploaded by another account without the user moving it. `manage_workspace` now needs to know the account for anything but listing and tidying the old root files. Files from before this release are not cleaned up by removal, because nothing says whose they are.
- **One-way?** No. The layout can be changed again in one session; files already written under account folders would stay where they are.
- **Probes:** *Confident:* removing an account should delete everything the server wrote for it on disk, with no question asked. *Not confident:* that letting an account's reads fall back to the old root files is wanted, rather than requiring the user to move them into an account folder first.
- **Inversion:** Between one shared folder that any account reads (simple, and removal cannot honour the Addendum) and fully separate per-account sandboxes with no shared past (clean, and the user's existing files become unreachable). The decision sits between them: new files are separated by account, old files stay readable from the root until the user tidies them.

## Context

ADR-205 made removing an account a full disconnect for credentials and in-memory state, and named the workspace as the gap it left. The workspace is the folder where the server writes what it fetches for the agent: Gmail attachments and archived messages, Drive downloads and exports, the images and attachments a scratchpad import extracts, and what the agent writes itself through `manage_workspace` or a scratchpad `send` to the workspace. All of it went into one folder, so removal had no way to tell which files were the removed account's. The Addendum's retention clause, quoted in ADR-204, covers those files as much as the credential.

The same gap ran through the scratchpad manager. Only a live binding (a Doc or Sheet imported for round-trip editing) recorded an account, so removal found those scratchpads and missed every email, sheet, Drive and Meet import.

The server serves one local user, who may connect several Google accounts. Separating accounts is about removal and about one account's tools not reading what another fetched, not about separating people.

## Decision

### 1. One folder per account

An account's files live in `<workspace root>/<slug>/`, where the slug is the credential file's name stem (`aaron_at_example_dot_com`). One function resolves a workspace name for an account: it sanitizes the name, rejects traversal segments, and joins it under the account's folder. Every writer goes through it. A write that would land outside the account's folder after symlinks are resolved, including through a symlinked parent that does not exist yet, is refused.

A writer that took a workspace name before (`getAttachment`, `archive`, Drive `download` and `export`, scratchpad imports, scratchpad `send` to the workspace, `manage_workspace` writes) takes it the same way now, relative to the account's folder.

Folders exist only for registered accounts, named from the address as the registry spells it, because a folder named any other way is one that removing the account does not find. Every `manage_workspace` operation that takes `email`, and the scratchpad's `attach` and its `send` to the workspace, resolve the address to a registered account, matching it without regard to case and using the registry's spelling: `Bob@Example.com` acts as a registered `bob@example.com`. An address no account is registered under is refused, with a pointer to `manage_accounts list`. Gmail and Drive writers use the address the call authenticated with, and the one place that creates folders refuses an account that is not registered or not spelled as the registry spells it, so no writer can create a stray folder.

An address whose slug another address would also get has no folder. The slug drops `/` and `\` and spells `@` and `.` as `_at_` and `_dot_`, so `a.b@x.com` and `a_dot_b@x.com` would share a folder; an address holding any of those four, in any case, is refused. Credential files are named by the same slug and keep that collision, which predates this record.

### 2. Permissions

Account folders are created mode 0700, and the workspace root is created 0700 when the server creates it. The server does not change the mode of a root that already exists, whether the user chose it through `WORKSPACE_DIR` or an earlier release created it. When an existing root is readable by its group or by other users, the server says so once on stderr at startup, naming the root and nothing inside it.

### 3. Readers stay inside the account

A tool that reads a workspace file by name (`manage_workspace read`, Gmail `send`, `reply` and `replyAll` attachments, Drive `upload`, scratchpad `attach` from the workspace, and the sources of `manage_workspace move`, `compress` and `decompress`) resolves the name in the calling account's folder. A scratchpad's attachments, which it holds as resolved paths, are checked against the sending account's folder before they are read.

If the name is not in the account's folder, the reader falls back to a file of that name at the root, so attachments and downloads from before this release keep working by the names the user knows. The fallback only reaches root entries that are not account folders: an entry directly under the root whose name has the shape of a slug is an account folder and is never a fallback target, and the check runs on the resolved path, so a symlink at the root that points into an account folder is refused. The shape is matched without regard to case. On a case-insensitive file system (WSL's `/mnt/c`, exFAT, vfat, SMB, ext4 with casefold) `BOB_AT_X_DOT_COM` opens Bob's folder, and Linux `realpath` keeps the case it was given, so the server recognises the name itself and does not rely on the file system to normalise it. Absolute paths and `..` segments never leave the account's folder or the root. Writes never fall back.

The fence is on names, not on accounts. A file name a call passes cannot reach another account's folder, whatever the name holds. A call that names another account in `email` acts as that account, as every Gmail and Drive call does; the server serves one local user, and choosing the account is that user's agent's call.

### 4. Removal deletes the account's folder

Removal resolves the folder through the same function and deletes it recursively, after checking that it is a directory and not a symlink, that it sits directly under the workspace root, and that its name is exactly the account's slug. A missing folder is not an error. A folder that fails a check is left alone, and the removal response says it was not deleted and why. The response lists the folder among what was cleared. A leftover folder counts as something the server held for the account, so removing an address that has only a folder left succeeds.

When Google refuses an account's refresh token (`invalid_grant`, ADR-205 section 2), the server discards the account's scratchpads and the files they own, but keeps the account's folder. The account stays registered and is usually re-authenticated: an OAuth app in Google's Testing mode sees its tokens expire every seven days, and deleting the user's downloads each week would cost more than it protects. Removing the account deletes the folder.

### 5. Files written before this release

Files at the root stay where they are. Nothing records their account, so neither removal nor the server can attribute them. `manage_workspace list` without an account shows them in a separate section as pre-dating per-account folders, each directory as one line with its file count and size, and `path` lists one directory in full; a list with an account gives only their count, since they can run to hundreds and every listing costs the agent context. `manage_workspace read` and `delete` without an account act on them, so the user can read and delete them. When the root holds no entry of the name such a call gives, the error says so, names the registered accounts whose folder holds that name, and says to pass `email`; it names no other file. Moving one into an account's folder adopts it.

### 6. Scratchpads record their source account

Every import (email, Doc, Sheet, Drive file, Meet transcript) records the account it read from on the scratchpad, alongside any live binding. Removal discards every scratchpad that holds content from the account. The files an import writes (email attachments, a Doc's embedded images) belong to the scratchpad: discarding it, by `discard`, by `send` with `keep: false`, or by removal, deletes them. A file a scratchpad merely references (a workspace file attached by name, a Drive file downloaded on attach) is the user's and stays. Scratchpads that expire through the age limit free their memory only; their files stay in the account's folder until the user deletes them or the account is removed.

## Consequences

### Positive

- Removing an account deletes everything the server wrote for it on disk since this release.
- A file name passed to one account's tools no longer reaches what another account fetched.
- Files the server writes are no longer readable by other local users when the server created the folders.

### Negative

- Sharing a file between accounts takes an explicit `manage_workspace move`, done as the receiving account on a root file, or a copy the user makes by hand.
- `manage_workspace` callers must pass `email` for most operations, a change agents learn from the error message on their first call.
- Root files from earlier releases are not covered by removal. Users who need them gone delete them through `manage_workspace` or by hand.

### Neutral

- The scratchpad attachment side-table distinguishes files a scratchpad wrote from files it references.
- The temporary files two paths stage in the operating system's temporary folder (a Doc's markdown export and a Drive image view) are unaffected: they are deleted before the call returns.

## Alternatives Considered

- **Keep one folder and record each file's account in an index.** Removal would delete the files the index names. Rejected: a second record has to be kept in step with the filesystem on every write, move and hand edit, and a file that misses the index is retained silently. A folder is its own index.
- **No fallback to root files.** Simpler, and nothing old is readable by an account at all. Rejected because it breaks every existing attachment name with no warning beyond "not found", while the old files are already readable by every account today; the fallback changes nothing for them and the separation holds for everything new.
- **Move root files into an account's folder on upgrade.** Rejected: nothing says which account a file came from, and a guess would put one account's files where another account's removal deletes them, or the reverse.
- **Tighten an existing root to 0700.** Rejected: a root the user chose may be shared with other tools on purpose, and changing modes on startup is a surprise. Account folders are 0700 regardless, which protects everything written from now on.
- **Delete the files of an expired scratchpad too.** Rejected: expiry happens without the agent asking, after a fixed number of tool calls, and a file the agent still meant to use would vanish. Removal and an explicit discard are requests to let go.
