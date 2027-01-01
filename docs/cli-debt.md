# Debt CLI

The Debt CLI is the user-facing adaptation of the separate Debt product. It
owns Debt command intent and Debt-oriented presentation; [debt.md](debt.md)
owns all Debt authority, lifecycle, relationships, persistence, and
concurrency judgment. Debt records confirmed unresolved work, not plans or
execution progress. Literal forms, flags, and properties belong to executable
leaf help and the parser, not this chapter.

## Commands and judgments

| Verb family | Purpose | Refusal and result boundary |
| --- | --- | --- |
| add, update | Create or change a Debt fact, including an addressed lifecycle judgment. | The Debt product decides identity, validation, disposition, no-op, and authority corruption; an addressed update replaces its requested facts and disposition atomically or writes neither on refusal. |
| doctor | Diagnose Debt authority and relationship health. | It reports; it never repairs. |

The Debt CLI adapts through the invocation facet, preserving native answers.
Root listing calls Debt's native list, and addressed reads use the same Debt
owner. Listing uses Debt's active or settled classification, defaulting to active
work, with explicit settled or complete selection applied before bounding. Readiness and blocking remain Debt-owned
graph views. The CLI offers no expression language or custom catalogue order.
The Debt CLI acquires only the input a selected verb permits and refuses an
ambiguous, surplus, or ill-formed request before invoking Debt. Catalogues cover
the World ledger; addressed operations name one flat Debt identity. The caller's
directory, Contract, Git state, or Akuma request never supplies an implicit
identity, state, or association. Debt commands accept no creator attribution.

## Presentation

Text helps a caller scan complete Debt identity, current disposition, priority,
and title, then follows an entity with owned relationship and evidence detail
when requested. Complete identifiers and opaque evidence remain copyable; the
renderer may wrap prose but must not silently truncate or invent Debt facts.
Standalone bounded Debt catalogues distinguish a complete observation from one
with more matching rows without inventing counts, recovery advice, or another
traversal interface (the composite World Debt board separately carries exact
observed totals and remaining counts under [kanshi.md](kanshi.md) and
[cli-output.md](cli-output.md)).
Debt text makes accepted work, a substantive refusal, retryable contention,
absence, and infrastructure failure distinguishable. JSON remains the same
public Debt value, not a reduced text-derived format. Addressed receipts use the
caller's selection for identity. Update receipts identify actual semantic field
changes, including a known unchanged result; they do not carry a projection-file
difference.
A no-op update is presented as unchanged, not as a newly written fact.
Catalogue presentation shares one concise row between standalone lists and
World: complete identity, disposition, priority, title, and any supplied
association, each stated once without a width-dependent variant. Exact activity
testimony, complete body and current explanation belong to targeted detail together with
prerequisite availability from the same observation. Prerequisite selection
accepts complete Debt and Contract identities. Addressed detail exposes their
observed states without treating an unavailable Contract as a missing one.

Debt presentation exposes open, done, and dropped work. Ready and blocked are
derived views of open work and its prerequisites, never stored progress.
Settlement may close a Debt after Contract acceptance; the CLI owns no second
completion decision.
