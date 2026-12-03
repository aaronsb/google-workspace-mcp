---
contract: adr/v1
kind: evidence
capability: accounts
status: accepted
date: 2026-12-02
deciders:
  - aaronsb
related:
  - ADR-201
  - ADR-203
  - ADR-305
  - ADR-309
  - ADR-310
---

# ADR-204: Google's November 2026 terms for AI tools that access Workspace

## Context

On November 24, 2026 Google published a Workspace AI Tools Addendum to its API terms, a new quota-tier scheme, and a blog post announcing both. Together they set rules for AI agents and the tools they drive when those tools reach Google Workspace data. This server is such a tool. It runs on the user's machine, under an MCP client that an AI agent drives, and it calls the Gmail, Calendar, Drive, Docs, Sheets, Slides, Tasks, People and Meet REST APIs directly.

The project ships no OAuth client. Each user creates a Google Cloud project and a Desktop OAuth client and hands the server its client ID and secret (ADR-201). Google's terms therefore bind each user as the developer of their own API client, not the project.

This record collects what Google published, quoted from the pages, and states how the project reads each term. It decides nothing. Quotes were checked against the live pages on 2026-12-02, and checked again the same day after a review. "…" marks an elision. Each quote comes from one passage; where two passages from different sections stand side by side, the text names both sections.

## Sources

| Source | URL | Date on the page |
|---|---|---|
| Workspace AI Tools Addendum | https://workspace.google.com/terms/ai-tools/ | "Last modified: November 24, 2026"; no effective date on the page |
| Quota usage tiers | https://developers.google.com/workspace/guides/quota-usage-tiers | "Last updated 2026-12-01 UTC"; key dates in its "Rollout roadmap and key dates" table |
| Workspace Updates blog, "Simplifying agent access while keeping organizations in control: MCP servers, CLI, standardized usage tiers, and admin policies" | https://workspaceupdates.googleblog.com/2026/11/mcp-servers-cli-standardized-usage-tiers-now-available.html | November 24, 2026 |
| Google Workspace developer release notes | https://developers.google.com/workspace/release-notes | per-entry dates; the entries quoted here are dated October 12, 2026 |
| Google Cloud help, "Manage OAuth Clients", section "Configure OAuth Clients for AI Agents" | https://support.google.com/cloud/answer/15549257 | no date on the section |
| Google APIs Terms of Service | https://developers.google.com/terms | "Last modified: November 9, 2021" (unchanged) |
| Google Workspace User Data and Developer Policy | https://developers.google.com/workspace/workspace-api-user-data-developer-policy | "Last updated 2026-09-03 UTC" |
| Gmail API scopes | https://developers.google.com/workspace/gmail/api/auth/scopes | "Last updated 2026-09-10 UTC" |
| Drive API scopes | https://developers.google.com/workspace/drive/api/guides/api-specific-auth | "Last updated 2026-09-03 UTC" |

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
- "GWS API Policies" means "collectively, the API Terms (including the section titled “Prohibitions on Content”) and the Google Workspace user data and developer policy".
- "Third-Party Access Tool" means "any GWS Access Tool that is (a) provided or operated by a third party or (b) deployed or executed via a third-party AI Harness."

The terms open with "If you use or authorize any GWS Access Tool to access or interact with any GWS Access Point, the following terms apply:" and continue:

- Item 1: "The GWS Access Tool must use a Google MCP where the GWS Access Tool is or is driven by an AI Agent, an AI Harness or an AI model or service employing an AI model. You may not obfuscate or otherwise allow any GWS Access Tool to avoid classification as a GWS Access Tool or to circumvent this requirement to use a Google MCP."
- Item 2 opens "You may not engage in any of the activities (a) - (g) below:".
- Item 2(a): "Store any user data obtained via GWS Access Tools, including via a Google MCP, in a manner prohibited by the GWS API Policies, or otherwise process user data for any purpose other than to fulfill active, user-authorized tasks;"
- Item 2(b): "Store any Google Technical Information for more than 30 days;"
- Item 2(c): "Process any Google Technical Information for any purpose other than to fulfill active, user-authorized tasks;"
- Item 2(d): "Retain any user data obtained via GWS Access Tools or any Google Technical Information after you have disconnected the GWS Access Tool or revoked its access to the GWS Access Point(s);"
- Item 2(e) forbids scraping or systematic probing "beyond what is required for a user-authorized task"; 2(f) forbids using user data or Google Technical Information "for model training, fine-tuning, evaluation dataset building, or model distillation"; 2(g) forbids using it "to develop a product or service that is similar to a GWS Service."
- Item 3: "Without limiting the GWS API Policies, if Google reasonably believes that the GWS Access Tool has engaged in any of the activities in subsections (a) through (g) above, Google may immediately (1) restrict or remove the GWS Access Tool’s access to the GWS Access Point(s) and corresponding GWS Service(s); or (2) suspend or terminate your access to or use of the GWS Access Point(s) or corresponding GWS Service(s), as necessary in Google’s determination to stop the activity."
- Item 4: "You acknowledge that there are risks inherent to implementing a Third-Party Access Tool on a GWS Access Point, including the potential for:" … "You agree that Google will have no responsibility for or liability from these or any other acts or omissions of a Third-Party Access Tool."
- Item 5: "Except as amended by this Addendum, the API Terms remain unchanged and in full force and effect." … "In the event of a conflict between this Addendum and the remainder of the API Terms, this Addendum governs."

The Addendum contains no exception for internal use, individuals, personal accounts, or self-hosted or open-source tools. Item 1 does not use the word "external".

### The quota page

The page states an MCP requirement for external agents and an exemption for internal ones, in several sections. In "Tier and billing policies", under "MCP requirement and direct REST API limits for AI agents":

- "External AI agents or similar access tools must use Google Workspace MCP servers or the Google Workspace command-line interface" … "Starting February 1, 2027, external AI agents or similar access tools that call Google Workspace REST APIs directly instead of MCP are limited to Standard Tier quotas, regardless of the tier selected."
- The next paragraph: "Internal agentic use cases aren't required to use MCP. For eligible internal projects, customers can choose whether to use Google Workspace REST APIs, MCP servers, or gwscli, and can request higher per-project REST API and MCP server quotas under the internal-use exception."

In "Usage tiers", the item "Standard Tier with internal-use exception" describes a quota designation. Its whole paragraph reads: "Google Workspace customers can also designate projects as "Internal-use exception" and request higher per-project REST API and MCP server usage quotas without switching to the Scaled Tier. This exception applies only to projects used by users within the same Google Workspace organization that don't share their API or MCP access directly with third-party services. For internal agentic use cases, customers aren't required to use MCP and can choose to use REST APIs, MCP servers, or the Google Workspace command-line interface, gwscli. Enrolling requires Google Workspace super administrator privileges and a Cloud project that doesn't contain an OAuth client configured for an external audience."

So the page states two things. One is an exemption from the MCP requirement for "internal agentic use cases"; the page defines neither "internal" nor "external". The other is the internal-use exception, a quota designation for higher quotas, which carries four conditions: users within one Workspace organization, no direct sharing of API or MCP access with third-party services, enrollment by a super administrator, and no OAuth client configured for an external audience. The page does not say outright whether the MCP exemption depends on the designation. It states the exemption on its own in the roadmap and in "What you need to do", places it inside the designation's paragraph in "Usage tiers", and ties the choice of REST to "eligible internal projects" in "Tier and billing policies".

In "Google Workspace developer policy and Google terms" the page lists the "Workspace AI Tools Addendum, effective February 1, 2027, which includes:" and, in that list, "Internal agentic use cases aren't required to use MCP and can choose to use REST APIs, MCP servers, or gwscli." The Addendum's own text contains no such sentence.

On the hosted MCP servers: "Across GA Google Workspace MCP servers (Gmail, Calendar, Drive, Docs, Sheets, Slides, Chat, and Tasks), the Standard Tier is capped at 5,000 requests per day, per project, per product". Meet and People are not on Google's list.

### The blog post, the release notes and the agent client setting

- "AI agents or similar access tools must use Workspace MCP servers or the Workspace CLI to access Workspace data, rather than calling Workspace REST APIs directly."
- "Technical enforcement begins on February 1, 2027."
- It asks developers to select "Use this client for an AI-powered agent" (is_agentic) "on OAuth 2.0 clients used by AI agents in the Google Cloud console (traditional non-agent features should use a separate OAuth client)." It does not limit the setting to clients that call MCP servers.

The developer release notes, in entries dated October 12, 2026:

- "Starting November 11, 2026, Google Workspace MCP servers will reject requests from any app or integration whose OAuth client is not marked as agentic by selecting Use this client for an AI-powered agent."
- "OAuth clients that are not marked as agentic by November 12, 2026 will remain non-agentic and can't call Google Workspace MCP servers. To use MCP after this date, you will need to create a new OAuth client marked as agentic and update your app to use it."
- "Apps and integrations that are not AI agents, like those that only call Google Workspace REST APIs, are not affected by this change. If an existing OAuth client is used for both AI agent and non-agent features, create a separate OAuth client for the AI agent and mark only that client as agentic."

The Google Cloud help page says the setting is chosen "When creating or editing an OAuth 2.0 client ID", calls it a "self-declaration" that "identifies the client as representing AI agents that execute actions or retrieve context on behalf of users", says of an agentic client ID "Use exclusively for AI agents, automated tool execution, and Model Context Protocol (MCP) integrations.", and notes "Tagging an OAuth client does not grant additional scopes or privileges to access user data."

None of these pages says what the setting changes for direct REST calls.

### The API Terms

- "By accessing or using our APIs, you are agreeing to the terms below."
- "Collectively, we refer to the terms below, any additional terms, terms within the accompanying API documentation, and any applicable policies and guidelines as the "Terms."" The sentence before it: "If there is a conflict between these terms and additional terms applicable to a given API, the additional terms will control for that conflict."
- "If you are using the APIs on behalf of an entity, you represent and warrant that" … "(and all references to "you" in the Terms refer to that entity)."
- "Developer credentials (such as passwords, keys, and client IDs) are intended to be used by you and identify your API Client." … "Developer credentials may not be embedded in open source projects."
- "You will not misrepresent or mask either your identity or your API Client's identity"
- Section 3.a: "Google may suspend access to the APIs by you or your API Client without notice if we reasonably believe that you are in violation of the Terms."
- Section 8.a: "Google reserves the right to terminate the Terms with you or discontinue the APIs or any portion or feature or your access thereto for any reason and at any time without liability or other obligation to you."

### The User Data and Developer Policy

- The policy "contains additional information that governs your use and access to Google Workspace developer products and services requesting user data, which include" … "other Google Workspace APIs, MCPs, and other developer tools requesting access to user data." The sentence that "governs the use of all Google API Services when you, the developer, request to access user data" names a different document, the Google API Services User Data Policy.
- It asks apps to request data in context: "For example, granularly require users to confirm the MCP, tool, skill, or other agentic behavior invocation."
- For apps using Restricted Scopes, the required security measures include encrypting user data "At rest on your systems.", "Keeping user data and credentials, specifically tokens such as OAuth access and refresh tokens, encrypted at rest." and "Protecting against prompt injection techniques by either using Google Cloud Platform's Model Armor or other prompt injection protection."
- "If an app is only used by users within your own organization, then these additional requirements do not apply."

### Scope classification

Google's Gmail scopes page lists `gmail.readonly`, `gmail.modify` and `gmail.settings.basic` under "Restricted scopes". The Drive scopes page lists `drive` and `drive.readonly` there. A read/write account of this server requests `gmail.modify`, `gmail.settings.basic` and `drive` (`src/accounts/oauth.ts:16-20`), and a read-only account requests `gmail.readonly` and `drive.readonly` (`src/accounts/oauth.ts:73-74`). Every account that includes Gmail or Drive therefore holds a restricted scope, and the read-only access mode does not take it out of the restricted-scope requirements. Those requirements reach any user who is not exempt as an internal app.

## How the project reads it

- **The user is the developer.** The project ships no OAuth client, and the API Terms forbid embedding developer credentials in open source projects. Each user's client ID identifies their own API Client, and each user is the "you" these terms bind.
- **The server is a GWS Access Tool driven by an AI Agent.** It is software used to obtain user data via the Workspace REST APIs, which are GWS Access Points. An AI agent drives it through an MCP client, which is an AI Harness. Item 1's "must use a Google MCP" applies to it by its words.
- **It is also a Third-Party Access Tool.** The project provides it, and it runs under a third-party harness. Under Item 4 the user, as "you", acknowledges the risks of such a tool, and Google disclaims responsibility and liability for its acts or omissions.
- **The server calls the REST APIs directly and does not disguise itself.** Requests go out under the user's own OAuth client. The server sets no custom User-Agent and does nothing to hide that an agent drives it, so Item 1's ban on obfuscation and the API Terms' ban on masking identity are met by doing nothing. The channel Google names for declaring agent use is the "Use this client for an AI-powered agent" setting on the OAuth client, which the user controls. The project's setup instructions do not mention it today; see the open questions.
- **Meet and People are not on Google's list of MCP servers.** This record found no Google MCP for either; that is not a proof that none exists. Where none is "made available by Google", access through this server cannot meet "must use a Google MCP" as written, and whether Item 1 still applies is unanswered.
- **Enforcement.** Google states its technical enforcement as a quota limit: from February 1, 2027, external agents that call REST directly are held to Standard Tier quotas. The Addendum's own suspension clause, Item 3, is triggered by "any of the activities in subsections (a) through (g) above", which does not include Item 1, and it opens "Without limiting the GWS API Policies". Item 5 keeps the API Terms in force, and API Terms section 3.a lets Google suspend access "if we reasonably believe that you are in violation of the Terms". The Terms are defined to include "any additional terms"; the project reads the Addendum, which supplements the API Terms, as one of them. On that reading a breach of Item 1 can ground a suspension under section 3.a, and section 8.a lets Google end access "for any reason and at any time" in any case. The quota limit is the enforcement Google has described as technical; it is not the only remedy the text gives Google.
- **Precedence.** Item 5 says the Addendum governs in a conflict with "the remainder of the API Terms", and the API Terms say additional terms control in a conflict with them. The Terms also include "terms within the accompanying API documentation, and any applicable policies and guidelines", which may take in the quota page. The quota page's internal exemption is not in the Addendum, and the quota page describes the Addendum as including it. Whether the exemption narrows Item 1 or conflicts with it, in which case Item 5 makes the Addendum govern, the text does not say.
- **The internal exemption and this server.** The MCP exemption covers "internal agentic use cases". The internal-use quota designation adds the condition that the project's users "don't share their API or MCP access directly with third-party services". A user who runs this server under a hosted AI client gives a model service run by another company the use of the server's API access. The page does not say whether that counts as sharing access "directly", but the condition is likely to bear on such users.

## What the server does today, against the terms

### Credential storage

`src/accounts/credentials.ts` writes one JSON file per account holding the client ID, client secret, refresh token and granted scopes. The file is written with mode 0600 in a directory created with mode 0700 (`src/accounts/credentials.ts:48-49`; the registry likewise, `src/accounts/registry.ts:28-29`). Node applies those modes only when it creates the file or directory, so one that already existed keeps its earlier mode. The file is not encrypted and not kept in an OS keychain.

The maintainer has decided to keep it that way. A key stored on the same disk as the file it protects adds nothing, and OS keychains bring per-platform integration problems that are beyond the server's purpose. The protection is the file mode and the user's own disk encryption. This is a known gap against the policy's restricted-scope requirement to keep refresh tokens "encrypted at rest", accepted deliberately. Users in an internal-only deployment fall under the policy's own exemption.

### Files on disk

The workspace folder (`~/.local/share/google-workspace-mcp/workspace/` by default, or `WORKSPACE_DIR`, `src/executor/workspace.ts:41-44`) holds downloads, attachments and exports. The server creates it with mode 0755 (`src/executor/workspace.ts:108`), so on a shared machine other local users can read the user data in it. The files are not encrypted, which bears on the restricted-scope requirement to encrypt user data at rest in the same way as the credential file.

Two paths write to the system temporary directory instead: viewing a Drive image inline (`gws-view-…`, `src/services/drive/patch.ts:352`) and importing a Doc into a scratchpad as Markdown (`gws-doc-export-….md`, `src/server/scratchpad/adapters/import-doc.ts:50-53`). Both delete the file in a `finally` block (`src/services/drive/patch.ts:371-372`, `src/server/scratchpad/adapters/import-doc.ts:79-82`), so a file survives only if the process dies in between.

Importing into a scratchpad also writes to the workspace. An email import saves every attachment by default (`includeAttachments = true`, `src/server/scratchpad/adapters/import-email.ts:24`; written at lines 67-68), and a Doc import saves the Doc's embedded images (`src/server/scratchpad/adapters/import-doc.ts:178-179`). These files are named by scratchpad id, not by account, and they stay after the scratchpad expires or the server exits.

### Logs

The opt-in `GWS_SAFETY_POLICY=audit` policy writes the full arguments of every operation it classes as a write to stderr (`src/factory/safety.ts:316-320`), and the ordinary per-call log line writes the first 200 characters of each call's arguments (`src/server/server.ts:100`). MCP clients often save a server's stderr to files, so these lines can hold user data for as long as the client keeps its logs. PR #241 removes argument contents from the per-call line; the audit policy stays as an explicit choice the user makes.

### Retention after disconnect

Item 2(d) forbids keeping user data or Google Technical Information after the tool is disconnected or its access revoked. Today, `removeAccount` in `src/accounts/registry.ts:66-77` deletes the registry entry and the credential file only. It does not revoke the token at Google. It does not clear scratchpads, which live in memory until they expire or the server exits, or the workspace files described above, which are shared across accounts and not tagged by account, so removal cannot find them.

Removal also leaves the cached access token usable. `case 'remove'` in `src/server/handlers/accounts.ts:220-228` does not call `invalidateToken`. `getAccessToken` returns a cached token without reading the credential (`src/accounts/token-service.ts:34-38`), and the always-on `account-access` policy allows a call when it cannot read the account's credential (`src/factory/safety.ts:229-243`). Nothing on the call path checks the registry. After removal the server can therefore keep calling Google for that account until the cached token expires, about an hour after Google issued it.

When Google answers a refresh with `invalid_grant`, `src/accounts/token-service.ts:71-77` drops the cached token, reports an error and asks the user to re-authenticate. It does not treat the account as revoked.

Planned in this release (v4.10.0), not yet merged: PR #241 (ADR-205, open) makes removal revoke the token at Google, evict the cached token and clear the account's in-memory state, and treats `invalid_grant` as a disconnect from Google's side. A follow-up in the same release gives each account its own workspace folder, which removal deletes and whose permissions it sets.

### Processing for user-authorized tasks

The server acts only when the agent calls a tool. It holds scratchpads, previewed operation sets and cached access tokens in memory, and writes files only where the sections above say. It builds no index, embedding store or profile. Whether the agent or the MCP client keeps such data is outside the server and up to the user's choice of client.

### Restricted-scope measures: confirmation and prompt injection

The policy asks apps to "granularly require users to confirm the MCP, tool, skill, or other agentic behavior invocation". The server asks for a confirmation in two places. A write with a standing effect, such as a Gmail filter, needs a preview of the exact change and a token from that preview (ADR-309), and a bulk write defined by a query applies only to the set its preview resolved (ADR-310). The opt-in policies in `GWS_SAFETY_POLICY` (`src/factory/safety.ts`; `draft-only-email`, `no-delete`, `read-only`, `audit`) block or log classes of operation; ADR-203 proposes moving them to a policy file. Other writes and sends run when the agent calls them, without a confirmation for each call, unless a policy blocks them. Whether the MCP client asks the user before each tool call depends on the client.

The policy also asks for "prompt injection protection". The server wraps Gmail HTML bodies in a Spotlighting block that marks them as untrusted content (ADR-305), and only when the caller asks for the HTML format (`src/server/formatting/markdown.ts:73-75`, `:86-89`); the default plain-text read is not wrapped. Drive and Docs content, Meet transcripts, contact fields and calendar descriptions reach the agent unwrapped. Issue #183 tracks extending the wrapping.

## Open questions

- **Whether "you" covers a consumer account.** The Addendum does not define "you" or "Customer". It is unclear whether its terms, written for Workspace, bind a person who uses a personal gmail.com account with their own client.
- **Whether one person's own client is "external".** The internal-use designation needs a Workspace organization and a super administrator. The page does not say how it treats a person who is both the developer and the only user, on a consumer account or on a Workspace account whose client has an external audience.
- **Whether the MCP exemption depends on the designation.** The page states the exemption both on its own and inside the designation's paragraph; see "The quota page".
- **Whether users should mark their client agentic.** The blog asks for the setting on clients "used by AI agents", and this server is driven by one. The release notes say clients not marked by November 12, 2026 "will remain non-agentic", while the help page says the setting is chosen "When creating or editing" a client; how the two fit for a client created after that date is not stated. A client that is not marked cannot call Google's MCP servers, which matters if the project moves to them. What the setting changes for direct REST calls is not documented. The maintainer has not decided whether the setup instructions should ask for it.
- **The Addendum and the quota page on scope.** The Addendum has no internal carve-out; the quota page has one and attributes it to the Addendum. See "Precedence" above.
- **Meet and People.** Whether "must use a Google MCP" applies where Google makes none available.
- **Whether the 30-day limit reaches anything the server keeps.** The server keeps no derived data, but the workspace folder may hold files an agent wrote from API results. Whether such a file is user data or Google Technical Information is not settled.

## Not decided here

The choice between calling the REST APIs as the server does now, moving to Google's hosted MCP servers, or a hybrid of the two is open. It has to be settled before February 1, 2027, when Google begins enforcement. This record informs that choice and does not make it.
