# Contract Model

The journal is the sole durable lifecycle authority. Git storage and effects,
worktrees, process outcomes, and read models derive from it; none is a second
state store. v4 accepts no compatibility or migration authority.

## Durable Authority

A Contract begins with immutable start and workspace coordinates and opaque
terms. Amendments replace effective terms and may explicitly replace the target
under [lifecycle.md](lifecycle.md). Each admitted Contract-addressed destination
fixes the addressed Contract and its worktree incarnation, rather than a local
path or a mutable appointment. Target changes retain their amendment identity
as a snapshot dependency; older testimony remains history, never rewritten to
name a newer destination. The journal records the
closed Contract vocabulary needed to bind and amend terms, retain a delivery
and any reintegration, admit producer testimony, mark the delivery
phase, and reach one terminal outcome. The canonical journal and its entry
identities are the handoff and recovery receipt.

The journal retains lifecycle facts and bounded intent only. It does not retain
raw process logs, patches, artifacts, telemetry, producer caches, or a
compatibility projection. Times, counts, elapsed durations, history order, and
combined Contract/Akuma views are read-time presentation, never independent
authority. Contracts retain no actor testimony. Persistence reads interpret
known content and ignore unknown content, including within nested records.
Required content, known value constraints, and canonical persisted bytes remain
mandatory. Original journal bytes stay unchanged; new facts contain only
current content. An older reader deliberately does not interpret unknown future
semantics. Retired `arc` lines are silently ignored on journal reads; their
original bytes remain unchanged. Public caller inputs remain closed.

A delivery may retain the caller's note as bounded intent independently of its
integration commit message. Each recorded delivery owns its note; reuse of an
earlier integration preserves that commit's original message without replacing
the new delivery's intent. Admitted amendments and abandonments retain any
caller-supplied reason as a journal note. Facts recorded without a note remain
complete authority without migration. Notes never participate in candidate
identity, testimony currentness, or placement eligibility.

Contract observation interprets each selected journal once against one frozen
Git authority. Its exact source bytes stay with the decoded history and folded
state, so admission consumes the same evidence that informed the decision. These
records are read models, not stored authority. The pure decision sees only their
completed, capability-free state projection. A requested Contract has a coherent
state or explicit absence; a missing observation entry is a broken observation,
not another representation of absence. A Contract has at
most one terminal outcome. An impossible fold, malformed durable authority, or
partial admission is corruption, surfaced exceptionally at the package boundary
with its native corruption cause, rather than a normal refusal or retry.

A captured execution checkpoint is an interpretation, not testimony that the
current invocation admitted anything. Completion may advance an existing
Contract without inventing a leading act. Only newly admitted facts belong to
that completion's execution progress; historical facts remain in its observed
journal. Invocation custody preserves the addressed Contract's identity and
never turns a dependent's head into the leading head. It retains confirmed facts
and effects, not unfinished normal answers. Each attempt has one native placement
judgment, not a parallel completion record. Custody witnesses the exact identity
and content of confirmed publication before it is exposed to observers or
trailing work can fail. Exact repeats do
not duplicate evidence, conflicting claims remain corruption, and distinct
facts do not collapse merely because their compact presentation is the same.
This evidence is transient and never a second recovery authority. The addressed
Contract's receipt head is not a later observation and cannot be replaced by
another Contract's completion.

## Gate Requirements And Testimony

Contract terms declare one or more opaque requirements for every selected gate.
Each attestation addresses a gate, one requirement, and its captured subject;
there is no additional gate-level aggregate testimony or legacy unaddressed form.
Requirements belong to the effective terms, while testimony remains durable
history even when its requirement is no longer declared. Requirement order is
presentation and persistence order only, never evidence identity or judgment.

The document boundary derives requirement identities. Core stores and judges
these opaque identities without learning declaration content, display indexes,
Markdown, or execution methodology. Generic currentness and universal gate
satisfaction belong to [lifecycle.md](lifecycle.md), not a producer-specific fold.

## Identity And Custody

Public coordinates are complete, prefixed identities. Each product family owns
its constructor, validation, collision policy, and persistence; consumers do
not repair a bare or partial identity. Contract identity mints from the bound
title as a word-boundary-fitted stem joined to a freshly drawn short random
suffix; a collision redraws the suffix under a bounded attempt budget and then
refuses rather than lengthening the identity. Human-facing identity stems
admit exactly one canonical spelling per identity: letter case, compatibility
forms, and separator runs fold, and a dot survives only as a sticky inner
joiner between words of one segment, never at an edge, doubled, or mixed with
other separators, so no canonical segment names a path special or a hidden
file. Acceptance is historical, not
constructive: every Contract identity minted under an earlier shape stays valid
everywhere, and no stored fact is rewritten. Human-facing identity construction
is stable and portable, while physical filesystem names remain Git's concern.
Aliases, globs, and other convenience selectors are read-time library input and
are never persisted as another identity.

Git alone mints and physically validates snapshot and patch identities. A
delivery holds one candidate identity relative to the immutable Contract start;
reintegration may change placement topology but cannot create a second candidate
identity. Core treats these as opaque values and knows neither Git objects nor
Markdown sections.

## Dependency Direction

Pact folds authority and makes pure legal decisions. The document boundary
prepares caller terms independently of Akuma execution. Git observes, persists,
admits, and performs physical effects. Git workspace observation consumes an
explicit appointment without depending on the workspace appointment owner.
Protocol is the only join between pact decisions and Git. Execution producers
use the shared process runtime and return to protocol. Library
composes those capabilities into package operations; CLI only adapts invocation
and renders adjudicated public values.

No lower or outer layer may skip this direction. Pact has no repository,
process, clock, working-directory, or physical-object authority. Core has no
document grammar or producer-specific rules. Persisted data exists only when a
named invariant and reader need it; otherwise it would be a competing state
surface.
