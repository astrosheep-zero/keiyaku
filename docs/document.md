# Contract Documents

This chapter owns the Markdown boundary for Contracts. It turns caller-authored
terms into private library values; it does not judge lifecycle legality, admit
journal facts, or perform Git effects. Core persists opaque document terms and
their identities, never a decoded body, section tree, or Markdown grammar.

## Contract Terms

A Contract document communicates its Intent, settled Design, intended write
Region, and optional Verification declarations. Intent is the supreme authority
of the Contract: it states the problem and baseline, the observable outcome
that defines success, and explicit boundaries or non-goals, independent of
implementation mechanics. Design records the settled approach, seams, and
grounded invariants — constraints that name who relies on them and what breaks
without them; Design details serve Intent and are amended when code reality
exposes a conflict rather than warping implementation to satisfy a flawed
detail. Those required terms must be structurally valid and nonempty where
meaningful; invalid documents are rejected before a lifecycle attempt. Refusal
is deterministic and reports one failure: independent structural problems are
not aggregated in a single attempt, and repairing the reported failure exposes
the next one. A document still needs full validation by its section owners
before it reaches admission, so no partially valid document is admitted.
Extensions may carry additional author terms without becoming core vocabulary.
Binding persists the author's validated document bytes without reformatting
them, so subsequent amendments match the authored text directly. Persisted
documents admitted under earlier section layouts remain readable in place
without migrating historical journals.

`Region` is planning evidence. It lets callers see likely interaction among
active Contracts, but grants no filesystem authority, predicts no eventual
diff, and never rejects concurrent work. A real dependency or an irreconcilable
interaction is instead an `after` relation owned by [lifecycle.md](lifecycle.md).
New or amended Region declarations that broadly cover the repository or a
whole top-level directory draw an advisory about likely noisy overlaps. The
advisory does not affect admission or overlap judgment.
A Region section is mandatory and accepts path patterns written as fenced
lines, list items, or bare lines; the forms union, blank lines never count, and
a genuinely foreign block kind is refused as a structural failure. Exact
document, Region-pattern, and fence grammar belong to leaf help and executable
specifications, not this owner law.

The document boundary reserves machine and guidance sections from author
extensions. Reserved names cannot silently become structured Contract terms.
Forking creates an ordinary new Contract from the source terms with a forked
title; it creates neither a source relationship nor a second document dialect.

## Requirement Derivation

Bind, amend, and fork derive each selected gate's current opaque requirements
from the effective document and gate selection. Review and custom gates use a
singleton derived from gate identity. Selected Verification requires valid
declarations and derives one requirement per distinct canonical execution
content: executor, script, and declared deadline. Exact duplicates share one
requirement. Valid declarations remain executable independently of gate selection.
Without `verified`, they create no placement requirements, and absent or
reference-only Verification does not prevent other Contract operations.

Declaration identity survives reordering. A declaration's current one-based
position is only an invocation and display selector, never durable requirement
identity. Adding or changing content creates its requirement without invalidating
other matching requirements; removing content removes only that current
obligation, preserving historical testimony. Requirement ordering carries no
evidence semantics. The boundary passes opaque requirements to core, which
neither parses declarations nor knows their positions.

## Amendments And Arcs

An amendment edits the current Contract document by applying one or more exact
substring replacements (`old` to `new`) to the persisted document bytes, then
revalidating the resulting complete document through the same structural and
section-owner rules as binding. Each `old` string must be nonempty and match
uniquely; missing, ambiguous, empty, or no-op replacements are refused. The H1
title, core sections, optional Verification, and author extensions may all be
amended through this single mechanism, while reserved headings and broken
structure remain refused. Untouched sections retain their exact bytes and
segment identities. An amendment never silently retargets its supplied terms to
a later document: document currency is judged by the lifecycle decision.
Explicit destination selection is an amendment intent, not a document edit, and
requires no document edit; its eligibility belongs to [lifecycle.md](lifecycle.md).

An arc names the current narrative chapter of one active Contract and carries
an optional freeform body. Earlier admitted chapters remain readable in that
same form. An arc frames the currently dispatched work without splitting
acceptance, gates, or settlement into a second lifecycle. Arc sequence and
terminal legality belong to [lifecycle.md](lifecycle.md).

## Boundary

The library decodes a document once per attempt and may pass only an
attempt-local, identity-stamped derivation required by the operation, including
its title and prepared Verification work. That derivation is not persisted,
cached, or exposed as a second document authority. A spent preparation discards
its derivation, and the fresh attempt derives from the authority it observes
without recapturing the invocation's immutable worktree bytes. Review testifies
to the document and worktree it actually observed. The sole lifecycle decision
judges a derivation's currency.

Public callers supply Markdown through the package boundary described by
[public-api.md](public-api.md). Rendering, detailed grammar, and private
decoded values do not cross that boundary.
