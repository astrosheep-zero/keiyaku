# Public API

The ESM package exposes the package root, the plugin entry, and a dedicated Pi
registration entry. The Pi entry exposes integration registration alone; it
provides no general execution facade. The root exposes Kei as the native Contract handle and Keis as the
Repo-bound Contract collection, Akuma as the standalone single-Akuma product, Akumas as the World-bound
plural Akuma composition, Debt as its independent product, Kanshi as an immutable
coordinate-bound composition for World, addressed Contract, count and Region
observation, Settings as a loader and immutable loaded value, Repo, World, and
the named `nuke` operation, and a World-bound read-only Attribution query handle
owned by [attribution.md](attribution.md). Attribution exposes no write or reset door.
Plugin types belong to the plugin entry. No other subpath, compatibility
alias, or other generic mixed orchestration facade exists. The one invocation
facet is `Keiyaku`, owned by [public-keiyaku.md](public-keiyaku.md). No private
execution, composition, or storage mechanism is reachable from these entries.

## Composition Boundary

Library validates caller values, composes concrete owner capabilities, and
presents public handles and results. It owns neither durable authority nor a
separate result model. Public construction stays synchronous and free of
filesystem observation.

Each crossing value has one structural declaration at its coherent domain owner.
The package root exposes native capabilities and explicitly named domain types;
structural validators and their implementation dependencies stay with their owners.
Every caller-facing declaration is available through the public entry, while
construction tokens, execution capabilities, and test injection remain private.
Library composes those declarations at caller and process boundaries; trusted
owner values are not revalidated while flowing through local composition.
Structural admission grants no product capability or business judgment.

Public domain operations take a readonly input object unless inputless or selecting
a primary coordinate or identity, which is supplied directly. Any operation that observes filesystem, SQLite, process, or Git state
is asynchronous and resolves only after its owned observation and ordered effect
complete. Pure value work and construction over resolved coordinates remain
synchronous. Callers pass ordinary JavaScript values; the owning boundary
validates them once rather than requiring callers to forge brands.

Malformed caller input and Markdown fail before repository observation. The
invocation facet admits the same caller values on its typed and generic faces,
including omitted empty input. A supplied Repo coordinate must be well-formed
and nonblank before discovery; a valid coordinate is ignored for World-only
selections. Domain non-admission is a returned refusal
or retry, never an expected exception.
Exceptional failures distinguish caller mistakes, corrupt authority, uncertain
publication, cancellation before admission, and unexpected internal failures.
Distinguished public SDK errors use one KeiyakuError class, with an optional
typed code identifying the owner condition and the owner's category retained.
A public guard recognizes that class and optionally tests a code. Structured
owner evidence remains immutable and directly readable. Contract boundaries
still wrap lower-owner corruption and selected Settings failures with the
native error as their cause; the shared class does not remove that boundary. Invocation adapters share one failure serialization preserving the owner's
category, disposition, causes, and confirmed effects. Exact input and error
shapes belong to generated declarations, leaf help, and executable
specifications.

## Contract Surface

`Repo` establishes the one Git world shared by its worktrees from the one
explicit worktree coordinate the caller supplies. A missing or unresolved
coordinate is caller-invalid input, never quietly replaced by an ambient
current directory. `Kei` is the native branded Contract handle created by
binding or selecting a complete identity within that repository; instance operations never accept a
second repository coordinate. The handle owns its Contract operations directly,
with their captured composition kept private. Its identity is directly readable without
exposing construction authority or changing its compact JSON projection. A handle
offers state, observation and guidance reads, history,
amendment, explicit Verification, delivery and its read-only preview, review,
and abandonment. `Keis.of(repo)` synchronously captures the Repo and an optional
already-loaded immutable Settings value. Its collection
operations never take another repository coordinate. They bind, select a handle,
resolve, list, wait, and reconcile either the captured world or one addressed
Contract. Construction performs no I/O and validates no product namespace.
Public construction is synchronous. The CLI and Akuma execution invoke the same
native owner operations with ordinary caller inputs. Neither the Git-world coordinate
nor a Contract handle exposes a second repair door. The composition's
worktree hooks and branch-freshness policy stay within Contract operations and
never configure Akumas; hooks and freshness are read from the captured Settings
by the operation that actually consumes them. There is no package-root Akuma
operation on the Contract collection.

Binding accepts either caller Markdown or a fork of existing terms. It may
associate a Debt through the post-admission association owned by
[settlement.md](settlement.md), but a Contract never makes Debt lifecycle a
Contract fact. Markdown is decoded only at the library edge; public callers do
not receive a decoded document, direct journal writer, Git handle, placement
operation, or private verification runner.

To amend, the caller supplies a nonblank reason and requests at least one
change. Omission retains admitted terms; only an explicit empty selection
clears a list. To abandon, the caller may give a nonblank reason. Admitted
reasons remain in Contract history under the [journal owner](model.md).

A bind target carries exactly three caller intents, and this chapter is their
sole owner. An explicit target is either a caller-selected existing branch or an active
Contract's appointed managed worktree. A branch is canonicalized at the
boundary, never created by Keiyaku, and cannot name Keiyaku-owned storage. A
Contract destination identifies its exact appointed worktree incarnation and
starts new Markdown work at its committed head, without capturing local edits. An omitted target takes the current attached branch of
the Repo worktree coordinate the caller explicitly supplied; a committed HEAD
attached to no branch is targetless, and a HEAD that does not exist yet is
refused as such rather than reported as a missing target. A deliberately absent
target is targetless. The default branch is resolved within bind coordinate
observation, never pre-read by an adapter or taken from an ambient process
directory. Forking differs only
in what omission means: an omitted target copies the source target including
its physical incarnation, a deliberately absent target clears it, and an
explicit target overrides it; omitted gates and prerequisites copy the source's
terms, explicit gates or prerequisites override them, and an optional Debt
association is supported just like Markdown binding. Forking retains the source
start even when the destination changes.
Amendment accepts an explicit existing branch, an active Contract destination,
or a deliberately absent target (clearing to targetless) through that same
target boundary. Omission preserves the effective target;
it neither selects the invocation branch nor inherits a former destination's
landing target. Target eligibility is owned by [lifecycle.md](lifecycle.md).
Gates remain opaque public words; the package does not infer a custom gate's meaning or manufacture its producer.

A Contract wait observes the addressed journals themselves, without requiring an
Akuma World or Dispatch. It captures each selected journal's head at entry and
returns when any or all selected Contracts have a later witnessed change or are
observed terminal. An already-terminal baseline satisfies the wait but is not a
new change. Missing authority is explicit, including after
baseline, and a deadline preserves witnessed progress without changing its
subjects. Cancellation retires the wait's owned observation. Each invocation
starts anew; no cursor, acknowledgement, or replay is persisted. The handle
and collection use the same native owner.

Contract boards and observations are frozen read-time views of the journal and
Git state. Catalogues identify their owner family even when empty and share a
compact summary, while an exact addressed read
retains requested detail and the availability of each observation. They show the
adjudicated phase, current gate and dependency state, delivery and target/worktree
observation needed by a caller, but are neither lifecycle authority nor a second
eligibility judge. The targeted Contract read does not infer reverse dependencies.
Addressed Kanshi status adds direct reverse evidence through a separate
journal-only enrichment within the same frozen observation. It does not broaden
the native Contract read. Text rendering may shorten physical Git identities
only when unambiguous; product identities remain complete. Ordinary reads do
not prepare a candidate to judge testimony. Exact
reads retain each recorded verdict whose applicability is pending; compact rows
summarize the unmet gate without implying a combined verdict or obscuring a
known failure, stale testimony, or missing testimony.

Contract listing defaults to active work and may select settled work or both,
using the lifecycle owner's classification before bounding. It preserves complete
matching membership when no limit is selected, with one recent-journal order over
the selected set. An explicit bound reports whether that same observation contains
additional matching rows. Listing is readable-only for individual journal
records: a locally unreadable or conflicting Contract journal contributes no row.
[public-results.md](public-results.md) owns its skipped count and partial-coverage
meaning. Cancellation, shared enumeration, frozen snapshot, and Git execution
failures still fail the catalogue. Exact addressed reads, mutations,
Verification, and every other reader keep their strict authority contract. Active
rows retain compact actionable physical attention and explicit unknown
availability from the existing workspace and target observers;
only selected active rows receive physical observation. Settled rows come from
existing terminal journals, retain their terminal phase, and carry no workspace
or target attention. They never observe retired workspaces or physical targets.
Exact addressed observation owns full physical workspace detail and preserves
native per-requirement evidence and stable identities. A retired workspace
has no target distance; absence of a comparison is not an unknown distance.
A current Verification
position supplements that identity for display; it never replaces it.
Contract selector resolution is a read-only, invocation-scoped capability. A
complete identity is validated without consulting repository authority or proving
existence; the requested operation owns absence. Contracts have no short
selectors or aliases; omitted selection matches the exact canonical worktree
coordinate among active Contracts with a managed, appointed worktree, never an
ancestor or inferred namespace. The caller supplies an absolute directory
coordinate or uses the explicit Repo's pinned worktree coordinate; resolution
never consults ambient process state.

Contextual resolution freezes complete live membership, never a bounded
catalogue. It derives phase and managed workspace appointment without
observing gates, prerequisites, physical workspaces, or targets. Unrelated
physical observation failures cannot prevent selection; corrupt observed
journal authority remains exceptional. Invalid, ambiguous, and unmatched
contextual selectors return operation-owned refusal evidence. Malformed caller
values or invalid coordinates are caller-input errors, while corrupt or
unavailable authority remains exceptional with its native cause. Resolution
neither creates a handle nor reserves selection for a later mutation, which
retains its own admission judgment.
The default listing remains the live board; explicit settled selection reads
terminal records without changing the active membership used by selector resolution.
Listing remains a read-time projection, not a lifecycle judgment.

Explicit verify is a native Contract operation selecting all current
declarations or one by its current one-based position. Selection is only an
invocation convenience, never persisted evidence identity. It captures the
appointed worktree under delivery's clean-worktree and explicit dirty-capture
rules and prepares the exact prospective integration without admitting a
candidate, delivery, review, or reintegration. Preparation conflict is typed
non-admission, not conflict handoff. It always executes the selected work.
With `verified` selected, it admits each terminal check independently, then
requests ordinary completion using current generic requirement evidence. Only an
already-delivered Contract can place. Without that gate, it returns execution
results without recording testimony or requesting completion. Verification remains
independent of review and delivery. Only verify selects Verification currency
from captured Settings. By default, unchanged candidate content survives clean
target reintegration; strict currency requires the tested integration. Both
invalidate on explicit retargeting. Results identify the snapshot actually tested;
Settings edits never rewrite testimony.

Delivery preview observes a prospective candidate through a dedicated native handle
operation, separate from delivery admission. CLI and other adapters consume that
same typed result. It never runs Verification, reconciles, settles, or continues
dependents. It executes through the same local owner.
The observation is not a reservation: delivery observes again.

`Delivery` is the captured candidate and integration value. An explicitly
requested delivery preview is the sole full-patch presentation surface. Newly confirmed
placement may additionally carry a compact diffstat from its integration pair, read
outside the placement fence before snapshot custody retirement. Its diff may
be unavailable when Git can no longer supply the captured bytes; that absence
is not a lifecycle error and the diff is never persisted, gated, or cached as
authority.

Native Contract abilities keep process custody private while their
JSON projection retains the single compact owner answer. Guidance reads preserve
exact requested content and distinguish missing authority. Contract historical
reading has one caller model: a bounded page of semantic journal records, or one
exact record opened by a copyable address from that page. A page reports the
journal's retained range and the records it omits, and never infers current
lifecycle from its own slice; its addresses are stable append positions that
later facts and optional associations cannot renumber or reorder. Page and exact
reads expose the same complete retained record at an address, including the
historical terms that made it meaningful. An amendment reports its admitted
replacement terms, not an inferred comparison with earlier terms. History never
substitutes current guidance or invents a snapshot the journal never kept. An
unknown address is a normal unknown-history answer naming the addressed Contract,
distinct from absent authority; corruption and required observation failures
remain exceptional. Optional Dispatch
enrichment follows [Dispatch's isolation law](dispatch.md): it never supplies a
journal address, its source failure remains visible alongside readable journal
history, while the addressed Contract's own corrupt authority remains exceptional.

A caller submitting review testimony supplies a nonblank summary; historical
testimony remains readable whether or not it included one.

Delivery, review, verify, and delivery preview each expose one promised answer
and an optional observation callback. Execution never depends on observation; a callback cannot
hold custody, cancel execution, or change finality, even when it throws or
rejects asynchronously. Caller cancellation alone requests a stop. Observations
name confirmed admission and witnessed trailing work without becoming a
scheduler, durable timeline, or second result model.

Legitimately absent Contract reads return absence. A missing requested entry in
a supposedly complete observation remains a broken observation, and corrupt
persisted authority remains exceptional. Forking distinguishes legally unavailable
source terms from corrupt source authority rather than disguising corruption as
an ordinary refusal.

## Product Boundaries

Settings owns explicit configuration loading; its resolved project directory
coordinate is named cwd consistently with standalone akumaName catalogue access.
Omission selects no project scope: the loader never substitutes the ambient
working directory or discovers an ancestor project. Loaded Settings are an
explicit shared resource captured once at Contract construction. Contract
operations retain derived values, not a live Settings
observation, and read a namespace only at the operation that consumes it.
Omitted Settings selects no bind gates by default, accepts only built-in gate
names, keeps hooks empty, leaves branch freshness false, and uses optimistic
Verification currency even when its namespace or selection is absent. Malformed
verification configuration fails only verify as caller-invalid input with its
native Settings cause, before observation or admission. Supplied Settings
selects product behavior: omitted bind gates use the configured default bundle
or the built-in review obligation when no default exists. Explicit selections
accept built-in names and configured bundles with first-seen deduplication;
unknown names fail as caller-invalid input before admission, with the built-in
and configured selection names exposed in the diagnostic. This discovery does
not validate unselected configuration. Custom obligations
must come from an explicitly configured bundle. Expansion does not infer
producer availability. An explicit empty selection needs no bundle
lookup and freezes no obligations; omitted amendment retains the admitted gates
without lookup, and a fork copies the source gates without expansion. A
malformed selected bundle or unavailable selected namespace fails the consuming
operation as caller-invalid input retaining the native Settings error, before
any admission, rather than falling back or refusing partially. Later
configuration changes never rewrite admitted gates. Bind, amend, and fork derive
the effective requirements from the selected gates and current document;
unchanged gate selection does not freeze requirements from an older document.

World construction and destructive world reset are owned by
[world.md](world.md). The package root names the reset operation `nuke`; it
accepts the explicit World confirmation and adds no reset authority to a
product handle.

The standalone Akuma product owns one Akuma's identity, execution, and public
handle. `Akumas.of(world, host?)` synchronously selects a single handle with `akuma(id)` and captures a World for selector, selection, creation, and fork
operations; callers do not repeat that World on each
operation. It retains an explicit Repo only for Contract selection or Dispatch
association and never infers Repo from World or World from Repo. `Akumas.akumaNames`
catalogues are grouped on Akumas, with captured-World access and standalone
explicit configuration coordinates over the same definition owner. Its bounded
catalogue and native error remain public; no public definition
loader joins the root. A single Akuma handle accepts optional PNG, JPEG, GIF,
or WebP attachments on Tell, including without nonblank prompt text. The root
exposes the caller's attachment types, not Heart's storage representation.
[Heart](akuma-heart.md) owns attachment admission and retention;
[providers](akuma-provider.md) either submit attachments natively or explicitly
refuse them rather than dropping them. The independent Debt product
likewise captures World and does not read or write Contract authority except
through the settlement owner. Its collection offers creation, a bounded list
including readiness disposition, and diagnosis. Every catalogue covers the flat
World ledger and selects lifecycle before bounding, under Debt's canonical
priority and identity order; there is no
public expression or custom-sort operation. Native batch reads preserve requested
peers and absence from one board observation. Addressed Debt handles offer reads
and atomic replacement of facts and freely reversible disposition. Explicit
completion and dropping belong to that addressed update, with no public batch
lifecycle operation. Settlement alone retains internal idempotent completion.
Board observation remains read-only. There is no planning or execution-progress
operation; [debt.md](debt.md) owns the three-state ledger and its dependencies.

CLI grammar, flags, help rows, and literal output are owned by the CLI chapters.
They are deliberately not copied into this package law. Mutation outcome
semantics are owned by [public-results.md](public-results.md); lifecycle legality
is owned by [lifecycle.md](lifecycle.md).

## Cancellation And Confirmed Effects

Review, delivery, verify, and preview carry caller cancellation through
execution. A stop request does not prove that publication did not occur.
Cancellation preserves confirmed admissions, movement and recovery evidence,
not an unfinished normal answer. Unknown Git publication is adjudicated under
independent, bounded read custody. Cancellation never skips resource retirement.
Attaching evidence creates a fresh KeiyakuError with immutable, directly readable
evidence and the previous failure as its standard cause. Frozen or shared
causes remain intact; without confirmed evidence to attach, pre-admission
cancellation retains the caller's original reason.
