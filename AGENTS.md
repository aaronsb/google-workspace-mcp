# AGENTS.md

This server gives an AI agent access to Google Workspace (Gmail, Calendar, Drive, Docs, Sheets, Tasks, Contacts and Meet) over the Model Context Protocol (MCP), across several Google accounts. Users bring their own Google Cloud OAuth client of type "Desktop app", and the server calls Google's REST APIs directly with that client.

This file is the working loop for anyone changing the code, coding agents included: where things are, the commands that prove a change works, and the rules the code keeps. [CONTRIBUTING.md](CONTRIBUTING.md) says what a contribution must show and how it is judged. [CLAUDE.md](CLAUDE.md) loads this file, so Claude Code reads the same rules as every other agent.

## Where things are

| Path | What lives there |
|---|---|
| `src/factory/manifest/*.yaml` | One file per service, declaring the operations each MCP tool exposes (ADR-300, ADR-304) |
| `src/factory/` | The generator that turns the manifests into tool schemas and handlers, the patch loader, and the safety policies in `safety.ts` |
| `src/services/<service>/` | Each service's patch: response formatters, hydration, and custom handlers where an operation needs more than one call |
| `src/google/` | The Google API client, and the descriptor generated from Google's Discovery documents (`descriptor.json`, `methods.ts`) |
| `src/server/` | The MCP server, the hand-registered tools (accounts, workspace, scratchpad, bulk and queue operations), the preview gate, response formatting and the session tracker |
| `src/accounts/` | The OAuth flow, the account registry, credential files and the token service |
| `src/executor/` | The workspace folder where the server writes files it downloads for the user |
| `src/coverage/` | The analyzer behind `make coverage`, which compares the manifests with Google's published surface |
| `src/__tests__/` | Vitest tests; `integration/` holds the live tests that call Google |
| `scripts/` | The gate scripts that `make check` runs, and the generators |
| `docs/` | [How it works](docs/how-it-works.md), [API coverage](docs/coverage.md), the generated [API surface](docs/api-surface.md), and the decision records in `docs/architecture/` |
| `.claude/ways/` | Project conventions for the agent-ways framework; the rules below summarise the ones every contributor needs |

`make help` lists every target.

## The gate

`make check` is the gate. It runs, in order: `typecheck`, `lint`, `check-gates`, `check-node-floor`, `check-doc-links`, `check-write-ops`, `test`, `build`, `smoke` and `smoke-orphan`. It needs no network and no Google account, and takes about 15 seconds on a developer machine. Run it before you push.

CI (`.github/workflows/ci.yml`) runs the jobs `test`, `type-check`, `build`, `lint`, `orphan-exit`, `engines-floor` and `engines-floor-reject` on every pull request to main. The two engines jobs run the built server on Node 22.12.0, where it must start, and on Node 20.19.0, where it must refuse to start; `make check` cannot run them on a newer Node. A separate workflow, `.github/workflows/descriptor-drift.yml`, runs `npm run check-descriptor` every week and on pull requests that change the descriptor or its generator.

While you work, run the narrower command for what you touched:

| Command | What it checks |
|---|---|
| `make test` | The mocked unit tests: no network, no account |
| `npx vitest run <file>` | One test file |
| `make typecheck` | Types in `src/` and in the tests (Vitest itself does not type-check) |
| `make lint` | ESLint over `src/` |
| `make manifest-lint` | Every manifest operation has a type, a description, and a resource or helper |
| `make check-gates` | Every test file is collected by a gate; `npm test` runs an allowlist of directories, so a test elsewhere runs nowhere |
| `make check-doc-links` | Every relative link in the Markdown resolves |
| `make check-node-floor` | The Node floor agrees in the places that declare it (see below) |
| `docs/scripts/adr cite --check` | Every ADR citation in the Markdown names a record that exists |

`make test-integration` (with `ACCOUNT=you@example.com` to pick an account) runs the live tests against Google with a configured account. It creates calendar events, Drive files, documents and Gmail drafts in that account and deletes them afterwards. It is not part of `make check` or CI, so run it when you change a request that Google receives, and say in the pull request whether you did.

The Node floor is `>=22.12` (ADR-102). It is declared in `engines.node` in `package.json` and in `mcpb/manifest.json`, executed by the `engines-floor` CI job, and enforced at startup by `MIN_NODE` in `src/node-floor.ts`. Raise it in all of them, and `make check-node-floor` tells you which one you missed.

## Proof before trust

A change brings what judges it. A fix starts with a test that the defect makes fail. A new capability starts with the test that would fail without it.

Watch each new test or check fail before you trust it. Either run it on the code before your change, or plant the defect it is meant to catch on a copy of the file:

```sh
cp src/x.ts src/x.ts.bak    # keep the real file
# plant the defect in src/x.ts, then run the test and see it fail
mv src/x.ts.bak src/x.ts    # restore the real file
```

Never undo a planted defect with `git checkout` or `git restore`, because they also discard any uncommitted work in the file. After restoring, run the test again and see it pass.

The pull request carries the proof: each gate's command and its result, and the runs that show each new test failing and then passing. A gate you could not run is reported as not run, with the reason.

## Invariants

These hold everywhere. A change that breaks one is wrong even when the tests pass.

- **stdout is the MCP protocol.** The server speaks MCP over stdio, so anything else written to stdout corrupts the stream. Every log line goes to stderr.
- **Logs carry no user data.** A log line never contains tool argument contents, tokens, client secrets or credential text. Tool-call logging names the tool and its operation only (ADR-205). MCP clients often save stderr to log files, and the user does not expect those files to hold their mail.
- **Every write to Google passes the safety policies** in `src/factory/safety.ts`. `generateHandler` applies them to every operation the factory generates. A hand-registered tool that writes to Google must call `evaluatePolicies` itself, as the scratchpad and batch do; nothing enforces this, and the header of `safety.ts` explains how the scratchpad once went uncovered. The per-account access level (ADR-202) is one of these policies and is always on. ADR-203, still proposed, moves enforcement into the Google client.
- **Writes whose effect the caller cannot see need a preview first.** A standing-effect write, such as a Gmail filter that acts on every future message, is a `preview` that returns the exact change and a token, then a write that refuses without that token (ADR-309, `src/server/preview-gate.ts`). A bulk write defined by a query previews the matching set, holds it server-side, and changes exactly that set (ADR-310, `src/server/preview-sets.ts`).
- **Content from Google is untrusted.** HTML returned to the model goes through `sanitizeHtmlForAgent` in `src/server/formatting/html-sanitize.ts`, which removes hidden content and injection characters and wraps the result in a spotlighting block that marks it as untrusted (ADR-305). A new path that returns HTML uses it instead of its own stripping. Only Gmail HTML is wrapped today; #183 tracks the other services.
- **Generated files are never edited by hand.** Change their source and run the generator; [Generated files](#generated-files) lists them.
- **`vi.mock()` lives in the test file that needs it,** never in a shared helper. Vitest hoists `vi.mock` per file, so a mock registered in a helper depends on import order (ADR-101). Import Vitest's globals explicitly: `import { describe, it, expect, vi } from 'vitest'`.
- **Google's terms for AI tools apply** (README section [Google's terms for AI tools](README.md#googles-terms-for-ai-tools), ADR-204). A change that keeps Workspace data longer or in a new place, or that reads from Google without the user asking for it (background reads, prefetching), says so in its pull request. #242 is the open question about the session tracker's background reads.

### Generated files

| File | Source | Regenerate with |
|---|---|---|
| `src/google/descriptor.json`, `src/google/methods.ts` | Google's Discovery documents | `npm run generate-descriptor` |
| `docs/api-surface.md` | The descriptor, the manifests, and Google's Discovery documents for the APIs not yet targeted | `npm run generate-api-surface` |
| `coverage-baseline.json` | The manifests compared with Google's published surface | `make coverage-update` |
| `src/version.ts` | `version` in `package.json` | `make version-stamp`; `make build` runs it |

The first three read Google over the network, so `make check` does not run them. `npm run check-descriptor` reports whether the committed descriptor still matches Google. Review the diff of a regenerated file before you commit it.

## Conventions

- **Operations are declared, not hand-written.** A new operation is an entry in `src/factory/manifest/<service>.yaml`. The descriptor already knows its path, HTTP method, parameters and scopes, and the factory generates its schema and handler. Add a formatter or a custom handler in the service's patch only when the default response is not enough. A new MCP tool registered by hand needs a reason the factory cannot serve. See [docs/coverage.md](docs/coverage.md#adding-one-yourself) and the `factory` way.
- **Tool responses hide the plumbing and say what to do next.** A response has the same shape whether the work ran directly or through a queue, and shows no internal state the agent cannot act on. Binary data never appears in response text; the text carries a reference to a file in the workspace instead. The generator appends next-step guidance to every response (ADR-303), so a custom handler returns only its own result. See the `api-design/tool-surface` way.
- **A cross-cutting feature covers every service.** Something that spans services, such as the scratchpad, bulk operations or account handling, is designed for all of them, even when it ships in steps. Record which services are deferred and why. See the `api-design/full-coverage` way.
- Where a format trades readability against fidelity, offer both modes (`api-design/dual-modes`). Content is composed first and its target bound at send time (`api-design/late-binding`).

The ways live in `.claude/ways/` and carry the detail. People running the agent-ways framework see them when their work touches the matching files.

## Decisions

Design decisions are Agent Decision Records (ADRs) in `docs/architecture/`, in three domains: `core` (100s), `auth` (200s) and `api` (300s). Records follow the adr/v1 contract that `docs/architecture/adr.yaml` declares, and `docs/scripts/adr` creates and edits them. Use the tool rather than hand edits, because it checks what a hand edit skips.

| Command | What it does |
|---|---|
| `docs/scripts/adr list` | Lists every record with its status |
| `docs/scripts/adr view <n>` | Shows one record |
| `docs/scripts/adr new --help` | Shows the fields a new record needs: domain, title, kind, verb and capability |
| `docs/scripts/adr lint --check` | Checks every record against the contract |
| `docs/scripts/adr cite --check` | Checks that every ADR citation names a record that exists |

A change that needs a design decision records it first, as a proposed ADR, and the maintainer accepts it before the code is built. Before you change an area, read the records that govern it.

## Writing

These rules apply to docs, code comments, commit messages, pull requests and issues.

- Write plain present-tense English, the way an engineer explains something to a colleague. Use the past tense for history.
- State each fact once, and point to the place that states it.
- In Markdown, write each paragraph on one line. Do not hard-wrap prose.
- Commits are conventional commits (`fix(gmail): ...`, `docs(contributing): ...`), with the subject in the present tense and the body wrapped at 72 columns. The body says why.
- No AI attribution trailers are required. The pull request states how the code was written.
