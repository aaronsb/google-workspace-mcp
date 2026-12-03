# Contributing to Google Workspace MCP

Contributions are welcome. You can write them by hand, with AI coding agents, or both. This page says what judges a change and what a contribution must show. [AGENTS.md](AGENTS.md) holds the working loop: where things are in the code, the commands that prove a change works, and the rules the code keeps. Read it before you start; coding agents read it too.

## What judges a change

### The gates

Every pull request runs the CI jobs in `.github/workflows/ci.yml`: the unit tests and the repository checks, the type check, the build, lint, a check that an orphaned server exits, and two jobs that run the built server on the oldest Node it supports and on one below it. A pull request merges only when they pass.

`make check` runs the same checks on your machine, apart from the two Node floor jobs, in about 15 seconds. It needs no network and no Google account. [AGENTS.md](AGENTS.md#the-gate) lists what it runs and the narrower commands to use while you work.

### A test seen failing first

A contribution brings what judges it before its code. A fix starts with a test that the defect makes fail. A new capability starts with the test that would fail without it.

Each new test or check is seen failing before it is trusted. Run it on the code before your change, or plant the defect it catches on a copy of the file, and then see it pass with your change. [AGENTS.md](AGENTS.md#proof-before-trust) gives the procedure.

## Setting up

1. Fork and clone the repository.

2. Install dependencies and build. This needs Node 22.12 or newer:
   ```bash
   npm ci
   npm run build
   ```

3. Set up Google Cloud OAuth credentials:
   - Create OAuth 2.0 credentials in Google Cloud Console
   - **Important**: Choose "Desktop app" type (not Web application)
   - Enable the APIs you want to use, as listed in the README's [Install](README.md#install) section
   - Note your Client ID and Client Secret

4. Run the server with your Google API credentials:
   ```bash
   GOOGLE_CLIENT_ID=your_client_id \
   GOOGLE_CLIENT_SECRET=your_client_secret \
   node build/index.js
   ```
   The server speaks MCP on stdin and stdout, so on its own it waits for a client. Point an MCP client at the same command, as the README's [Install](README.md#install) section shows, to use it.

5. Run the gate:
   ```bash
   make check
   ```

The OAuth client must be of type "Desktop app"; no redirect URI needs to be registered. When you authenticate an account, the server starts a callback server on `127.0.0.1`, on a random port, and stops it once the browser callback arrives.

The OAuth client is yours, so Google's terms for AI tools apply to you as its developer. See the README section [Google's terms for AI tools](README.md#googles-terms-for-ai-tools).

## The pull request

- One change per pull request, on a branch of its own (`fix/...`, `feature/...`, `docs/...`).
- Fill in the [pull request template](.github/pull_request_template.md).
- The pull request carries its proofs: each gate's command and its result, and the runs that show each new test failing and then passing. A gate you could not run, such as `make test-integration` without a Google account, is reported as not run, with the reason.
- It says what it changes on Google's side: OAuth scopes, mail sent, files shared or people invited, data the server keeps, and reads the user did not ask for. The template asks.
- Update the docs that describe what you changed, in the same pull request.
- Commits are conventional commits (`fix(gmail): ...`, `docs(readme): ...`). [AGENTS.md](AGENTS.md#writing) has the writing rules.

The maintainer merges with a regular merge commit, so the branch's commits stay in the history. Keep each commit a step that makes sense on its own.

### When the maintainer adds to your branch

A pull request that is close often needs a little more to fit: a conflict with `main` resolved, a safety-policy check for a new way to send mail, a default adjusted. Rather than send it back, the maintainer may add commits to your branch. Your commits stay exactly as you wrote them: nothing is rebased, squashed or force-pushed. The maintainer's commits go on top, a comment on the pull request says what they add and why, and the pull request merges under your name.

This needs "Allow edits by maintainers" left on, which GitHub turns on by default for a pull request from a fork. If you would rather make a change yourself, say so in the pull request.

### How the code was written

State how the code was written: with AI agents, naming the model and the tool if you know them; by hand; or mixed, saying which parts. Nothing is rejected for how it was written. Every change runs the same gates and gets the same review.

### The submitter answers for it

Before you open the pull request, run the gates and read the whole diff yourself.

The person who submits a pull request can explain its purpose, what caused the need for it (the defect or the missing capability), its effects (what it changes and what could break), and its value to the people who use the server. Review will question the design, its trade-offs and the proofs, and the submitter defends them in their own words.

A change is not merged without that defence. Effects the submitter has not examined, or that the proofs show to be harmful, block it. A change that nobody can explain or defend is closed, whoever or whatever wrote it.

## Issues and design decisions

Bug reports and feature requests have their own templates. To ask for a Google API method the server does not expose yet, see [Asking for a method](docs/coverage.md#asking-for-a-method).

Decisions are recorded as Agent Decision Records (ADRs) in [docs/architecture/](docs/architecture/), created and checked with `docs/scripts/adr`. A change that needs a design decision records it first, as a proposed ADR, and the maintainer accepts it before the code is written. If you are not sure whether a change needs a decision, ask in its issue. [AGENTS.md](AGENTS.md#decisions) lists the commands.

For background on the code:

- [How it works](docs/how-it-works.md): the build-time and runtime split, the descriptor, the factory
- [API coverage](docs/coverage.md): what is exposed, what is not, and how to add an operation
- [The full API surface](docs/api-surface.md): every method Google publishes for the APIs the server targets

## Licence

Contributions are made under the [Apache License 2.0](LICENSE).

This project was MIT-licensed through v3.0.0. The MIT notice is kept in [LICENSE-MIT](LICENSE-MIT), and contributors from that period are credited in [NOTICE](NOTICE). Apache 2.0 adds an explicit patent grant and a requirement to state changes, and takes away nothing MIT allowed.

## Conduct

Participation is covered by the [Code of Conduct](CODE_OF_CONDUCT.md).

## Security

Report vulnerabilities privately, as [SECURITY.md](SECURITY.md) describes, not in a public issue.
