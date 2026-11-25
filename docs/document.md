# Contract Documents

This chapter owns the Markdown boundary for Contracts. It turns caller-authored
terms into private library values; it does not judge lifecycle legality, admit
journal facts, or perform Git effects. Core persists opaque document terms and
their identities, never a decoded body, section tree, or Markdown grammar.

## Contract Terms

A Contract document communicates its context, objective, design, intended
write Region, acceptance criteria, and optional Verification declarations.
Those required terms must be structurally valid and nonempty where meaningful;
invalid documents are rejected before a lifecycle attempt. Refusal is
deterministic and reports one failure: independent structural problems are not
aggregated in a single attempt, and repairing the reported failure exposes the
next one. A document still needs full validation by its section owners before
it reaches admission, so no partially valid document is admitted. Extensions
may carry additional author terms without becoming core vocabulary. Binding
persists the canonical rendering of the decoded terms rather than the caller's
literal byte stream: layout-only authorship is normalized at admission and
never reappears as phantom changes in later amendment diffs.

`Region` is planning evidence. It lets callers see likely interaction among
active Contracts, but grants no filesystem authority, predicts no eventual
diff, and never rejects concurrent work. A real dependency or an irreconcilable
interaction is instead an `after` relation owned by [lifecycle.md](lifecycle.md).
A Region section is mandatory and accepts path patterns written as fenced
lines, list items, or bare lines; the forms union, blank lines never count, and
a genuinely foreign block kind is refused as a structural failure.
Region amendments may replace the intended patterns or incrementally extend them;
extension preserves first-seen order and removes identical canonical patterns.
Where Keiyaku writes Region content back, it writes one bare pattern
per line whatever form the author used. Exact document, Region-pattern, and
fence grammar belong to leaf help and executable specifications, not this owner
law.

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

An amendment is an explicit operation over whole Contract sections. It may
replace, append to, add, update, or remove the section forms that support that
meaning; ambiguous or invalid operations are refused. Unlike a bind document,
whose H1 fixes the Contract's name, an amendment may open with one optional
title heading that carries no operation meaning; any other content outside its
operation sections is refused. Untouched source terms retain their identity. An
amendment never silently retargets its supplied terms to a later document:
document currency is judged by the lifecycle decision. Explicit destination
selection is an amendment intent, not a Markdown section operation, and requires
no document edit; its eligibility belongs to [lifecycle.md](lifecycle.md).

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
