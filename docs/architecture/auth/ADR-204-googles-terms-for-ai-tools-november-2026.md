---
contract: adr/v1
kind: evidence
capability: accounts
status: proposed
date: 2026-12-02
deciders:
  - aaronsb
related:
  - ADR-201
---

# ADR-204: Google's November 2026 terms for AI tools that access Workspace

## Context

On November 24, 2026 Google published a Workspace AI Tools Addendum to its API terms, a new quota-tier scheme, and a blog post announcing both. Together they set rules for AI agents and the tools they drive when those tools reach Google Workspace data. This server is such a tool. It runs on the user's machine, under an MCP client that an AI agent drives, and it calls the Gmail, Calendar, Drive, Docs, Sheets, Slides, Tasks, People and Meet REST APIs directly.

The project ships no OAuth client. Each user creates a Google Cloud project and a Desktop OAuth client and hands the server its client ID and secret (ADR-201). Google's terms therefore bind each user as the developer of their own API client, not the project.

This record collects what Google published, quoted from the pages, and states how the project reads each term. It decides nothing. Quotes were checked against the live pages on 2026-12-02; "…" marks an elision.

## Sources

| Source | URL | Date on the page |
|---|---|---|
| Workspace AI Tools Addendum | https://workspace.google.com/terms/ai-tools/ | "Last modified: November 24, 2026"; no effective date on the page |
| Quota usage tiers | https://developers.google.com/workspace/guides/quota-usage-tiers | "Last updated 2026-12-01 UTC"; key dates in its "Rollout roadmap and key dates" table |
| Workspace Updates blog, "Simplifying agent access while keeping organizations in control: MCP servers, CLI, standardized usage tiers, and admin policies" | https://workspaceupdates.googleblog.com/2026/11/mcp-servers-cli-standardized-usage-tiers-now-available.html | November 24, 2026 |
| Google APIs Terms of Service | https://developers.google.com/terms | "Last modified: November 9, 2021" (unchanged) |
| Google Workspace User Data and Developer Policy | https://developers.google.com/workspace/workspace-api-user-data-developer-policy | "Last updated 2026-09-03 UTC" |
| Google Workspace developer release notes | https://developers.google.com/workspace/release-notes | per-entry dates |

The quota page's roadmap gives the Addendum's effective date: "The Workspace AI Tools Addendum takes effect" on February 1, 2027. It calls it the "Workspace AI Tools Addendum, effective February 1, 2027" in its list of applicable terms.

## What Google published

### The Addendum

The Addendum "supplements the Google APIs Terms of Service" and says "Capitalized terms not defined in this Addendum will have the meanings given to them under the Terms." It does not define "you", "Customer" or "user data".

Its definitions:

- "AI Agents" are "goal-oriented artificial intelligence (AI) systems or workflows that perform actions or tasks on your behalf in a supervised or autonomous manner."
- "AI Harness" means "the software layer that can deploy an AI Agent, invoke tools or APIs, or orchestrate tasks across one or more AI Agents."
- "Google MCP" means "a model context protocol server, endpoint, or tool interface (such as Google Workspace CLI), if made available by Google to enable GWS Access Tools to discover, connect to, and interact with GWS Access Points."
- "Google Technical Information" means "information related to the GWS Service(s) obtained or derived from access to or interaction with the GWS Access Point(s) (including vector embeddings, memory indexes, user profiles, organizational graphs, and findings) or from failure patterns established from calls to GWS Access Points. Google Technical Information does not include any user data."
- "GWS Access Point" means "a GWS API, connector, proxy, command line interface, or third-party service that you can connect to a GWS Service to allow you to access or obtain user data from or in the GWS Service."
- "GWS Access Tool" means "any AI Agent, AI Harness, software, application, AI model, service employing an AI model, or other tool that can be used to obtain or access user data via a GWS Access Point."
- "Third-Party Access Tool" means "any GWS Access Tool that is (a) provided or operated by a third party or (b) deployed or executed via a third-party AI Harness."

The terms open with "If you use or authorize any GWS Access Tool to access or interact with any GWS Access Point, the following terms apply:" and continue:

- Item 1: "The GWS Access Tool must use a Google MCP where the GWS Access Tool is or is driven by an AI Agent, an AI Harness or an AI model or service employing an AI model. You may not obfuscate or otherwise allow any GWS Access Tool to avoid classification as a GWS Access Tool or to circumvent this requirement to use a Google MCP."
- Item 2(a): you may not "Store any user data obtained via GWS Access Tools, including via a Google MCP, in a manner prohibited by the GWS API Policies, or otherwise process user data for any purpose other than to fulfill active, user-authorized tasks;"
- Item 2(b): "Store any Google Technical Information for more than 30 days;"
- Item 2(d): "Retain any user data obtained via GWS Access Tools or any Google Technical Information after you have disconnected the GWS Access Tool or revoked its access to the GWS Access Point(s);"
- Items 2(e) to 2(g) forbid scraping or systematic probing beyond a user-authorized task, using the data for model training, fine-tuning, evaluation datasets or distillation, and using it to build a competing service.
- Item 3: if Google "reasonably believes" a tool engaged in those activities, "Google may immediately (1) restrict or remove the GWS Access Tool’s access to the GWS Access Point(s) and corresponding GWS Service(s); or (2) suspend or terminate your access to or use of the GWS Access Point(s) or corresponding GWS Service(s), as necessary in Google’s determination to stop the activity."
- Item 4: "You agree that Google will have no responsibility for or liability from these or any other acts or omissions of a Third-Party Access Tool."

The Addendum contains no exception for internal use, individuals, personal accounts, or self-hosted or open-source tools.

### The quota page

- "External AI agents or similar access tools must use Google Workspace MCP servers or the Google Workspace command-line interface"
- "Starting February 1, 2027, external AI agents or similar access tools that call Google Workspace REST APIs directly instead of MCP are limited to Standard Tier quotas, regardless of the tier selected."
- "Internal agentic use cases aren't required to use MCP."
- The internal-use exception: "This exception applies only to projects used by users within the same Google Workspace organization" … "Enrolling requires Google Workspace super administrator privileges" … and "a Cloud project that doesn't contain an OAuth client configured for an external audience."
- On the hosted MCP servers, "the Standard Tier is capped at 5,000 requests per day, per project, per product".
- It lists generally available MCP servers for Gmail, Calendar, Drive, Docs, Sheets, Slides, Chat and Tasks. It lists none for Meet.

### The blog post

- "AI agents or similar access tools must use Workspace MCP servers or the Workspace CLI to access Workspace data, rather than calling Workspace REST APIs directly."
- "Technical enforcement begins on February 1, 2027."
- It asks developers to select "Use this client for an AI-powered agent (is_agentic) on OAuth 2.0 clients used by AI agents". The developer release notes say Google Workspace MCP servers reject requests from clients without that setting starting November 11, 2026.

### The API Terms

- "By accessing or using our APIs, you are agreeing to the terms below."
- "If you are using the APIs on behalf of an entity, you represent and warrant that" … "(and all references to "you" in the Terms refer to that entity)."
- "Developer credentials (such as passwords, keys, and client IDs) are intended to be used by you and identify your API Client." … "Developer credentials may not be embedded in open source projects."
- "You will not misrepresent or mask either your identity or your API Client's identity"

### The User Data and Developer Policy

- It "governs the use of all Google API Services when you, the developer, request to access user data." It names "other Google Workspace APIs, MCPs, and other developer tools requesting access to user data."
- It asks apps to request data in context: "For example, granularly require users to confirm the MCP, tool, skill, or other agentic behavior invocation."
- For apps using Restricted Scopes, the required security measures include "Keeping user data and credentials, specifically tokens such as OAuth access and refresh tokens, encrypted at rest." and "Protecting against prompt injection techniques by either using Google Cloud Platform's Model Armor or other prompt injection protection."
- "If an app is only used by users within your own organization, then these additional requirements do not apply."

The server requests `gmail.modify` and `drive`, which Google classifies as restricted scopes, so the restricted-scope requirements reach any user who is not exempt as an internal app.

## How the project reads it

- **The user is the developer.** The project ships no OAuth client, and the API Terms forbid embedding developer credentials in open source projects. Each user's client ID identifies their own API Client, and each user is the "you" these terms bind.
- **The server is a GWS Access Tool driven by an AI Agent.** It is software used to obtain user data via the Workspace REST APIs, which are GWS Access Points. An AI agent drives it through an MCP client, which is an AI Harness. Item 1's "must use a Google MCP" applies to it by its words.
- **It is also a Third-Party Access Tool.** The project provides it, and it runs under a third-party harness. Item 4 puts the risk of its acts on the user, not Google.
- **The server calls the REST APIs directly and does not disguise itself.** Requests go out under the user's own OAuth client. The server sets no custom User-Agent and does nothing to hide that an agent drives it. Item 1's ban on obfuscation and the API Terms' ban on masking identity are met by doing nothing, but nothing in the server makes the agentic use visible to Google either.
- **Meet has no Google MCP.** Meet access through this server cannot meet "must use a Google MCP" as written. The definition of Google MCP is limited to one "made available by Google"; whether Item 1 still applies where Google offers none is unanswered.
- **Enforcement as Google states it is a quota limit.** From February 1, 2027, external agents calling REST directly are held to Standard Tier quotas. The Addendum's suspension clause (Item 3) is tied to the activities in Item 2, not to the MCP requirement in Item 1.
- **The internal exception lives only on the quota page.** The quota page exempts internal agentic use within one Workspace organization, enrolled by a super administrator, in a project with no external-audience OAuth client. The Addendum, which is the binding text, states no such exception.

## What the server does today, against the terms

### Credential storage

`src/accounts/credentials.ts` writes one JSON file per account holding the client ID, client secret, refresh token and granted scopes. The file is written with mode 0600 in a directory created with mode 0700. It is not encrypted and not kept in an OS keychain.

The maintainer has decided to keep it that way. A key stored on the same disk as the file it protects adds nothing, and OS keychains bring per-platform integration problems that are beyond the server's purpose. The protection is the file mode and the user's own disk encryption. This is a known gap against the policy's restricted-scope requirement to keep refresh tokens "encrypted at rest", accepted deliberately. Users in an internal-only deployment fall under the policy's own exemption.

### Retention after disconnect

Item 2(d) forbids keeping user data or Google Technical Information after the tool is disconnected or its access revoked. Today, `removeAccount` in `src/accounts/registry.ts` deletes the registry entry and the credential file only. It does not revoke the token at Google. It does not clear scratchpads, which live in memory until the server exits. Files in the workspace folder (`~/.local/share/google-workspace-mcp/workspace/`) are shared across accounts and not tagged by account, so removal cannot find them. When Google answers a refresh with `invalid_grant`, `src/accounts/token-service.ts` reports an error and asks the user to re-authenticate. It does not treat the account as revoked.

Planned in this release (v4.10.0), not yet done: removal revokes the token at Google and clears in-memory state for the account. Each account later gets its own workspace folder, and removal deletes it. `invalid_grant` is treated as a revocation.

### Processing for user-authorized tasks

The server acts only when the agent calls a tool. Besides the credential and registry files, it writes only to the workspace folder, for downloads, attachments and exports the agent asks for. Everything else it holds (scratchpads, previewed operation sets, cached access tokens) is in memory and gone when the server exits. It builds no index, embedding store or profile. Whether the agent or the MCP client keeps such data is outside the server and up to the user's choice of client.

## Open questions

- **Whether "you" covers a consumer account.** The Addendum does not define "you" or "Customer". It is unclear whether its terms, written for Workspace, bind a person who uses a personal gmail.com account with their own client.
- **Whether one person's own client is "external".** The quota page's exemption needs a Workspace organization and a super administrator. It does not say how it treats a person who is both the developer and the only user, on a consumer account or on a Workspace account whose client has an external audience.
- **How Google identifies agent traffic on REST.** The `is_agentic` client setting is stated for MCP servers. Google does not say how it tells agent calls from other calls on the REST APIs, or whether a REST client is expected to carry the setting.
- **The Addendum and the quota page disagree on scope.** The Addendum has no internal carve-out; the quota page has one. Which governs a user who meets the quota page's exception is not stated.
- **Meet.** Whether "must use a Google MCP" applies where Google makes none available.
- **Whether the 30-day limit reaches anything the server keeps.** The server keeps no derived data, but the workspace folder may hold files an agent wrote from API results. Whether such a file is user data or Google Technical Information is not settled.

## Not decided here

The choice between calling the REST APIs as the server does now, moving to Google's hosted MCP servers, or a hybrid of the two is open. It has to be settled before February 1, 2027, when Google begins enforcement. This record informs that choice and does not make it.
