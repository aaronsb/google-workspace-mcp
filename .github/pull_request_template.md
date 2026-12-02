## Summary

<!-- What changes, in a few sentences. -->

## Issue

<!-- Closes #N, or "none". -->

## Proof

<!-- Required. Each command you ran and its result. Name each new test or check, and show it failing before the change (or with the defect planted on a copy of the file) and passing after. AGENTS.md has the gate and the procedure. -->

- [ ] `make check`:
- [ ] New tests seen failing, then passing:
- [ ] `make test-integration` (live Google; run when the change alters a request Google receives, otherwise say why not):

## Google-side effects

<!-- Required. Answer each line with "no", or say what changes and how it is gated (which safety policy applies, whether a preview is required). -->

- OAuth scopes requested:
- Sends email, or sends invitations or updates to other people:
- Shares or unshares a file, or invites anyone:
- Data the server keeps, where, and for how long:
- Reads from Google that the user did not ask for (background reads, prefetching):

## Purpose, cause, effects, value

<!-- Required, in your own words.
- Purpose: what the change is for.
- Cause: the defect or missing capability that made it necessary.
- Effects: what it changes, and what could break.
- Value: what it is worth to the people who use the server. -->

## Defence

<!-- Required, in your own words. Why this approach over the alternatives, and what it costs. Review will question the design, the trade-offs and the proofs. -->

## How the code was written

<!-- Required. One of: with AI agents (name the model and tool, if known); by hand; or mixed (say which parts). -->

## Not verified

<!-- What you could not check, and why. Write "nothing" if so. -->
