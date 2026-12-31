# Public Akuma Facets

This chapter owns the World-bound `Akumas` composition for creation, addressing,
and selection operations. It composes Akuma, Alias, Dispatch, and Contract
owners without moving any of their authority into Library. `Akuma` remains the
standalone product for one resolved identity; `Debts` remains an independent
World-bound product.

## Composition

`Akumas.of(world, host?)` captures one World and host at construction and synchronously selects single handles with `akuma(id)`. Composition creates no
cached resolution, parallel writer, or background integration queue. Callers do not repeat World on operations. Repo stays an
explicit separate coordinate for Contract selector and Dispatch association;
neither coordinate is inferred from the other. Every filesystem, Alias,
Dispatch, and Heart observation is awaited before its public Promise
settles. Contract-local hook and branch-freshness configuration does
not enter this composition.

Construction captures a host choice independently of observation. Detached hosting remains the default; an explicit in-process choice
runs locally admitted Bodies in the calling Node runtime. Changing the caller's
options afterward changes nothing, and selection never relocates an already
running Body. Host choice is not persisted or inherited by forked children. Shared-host lifetime and cancellation belong to
[akuma-execution.md](akuma-execution.md).

Construction may also capture an immutable host diagnostic observer. This
capability sees only plugin diagnostics produced in that host, never remote Body
logs, and cannot change public results.
The callback itself is captured, not a mutable caller options object; it enters
neither operation inputs nor persisted facts. Independent
compositions retain independent destinations. Plugin diagnostic defaults,
producer ownership, and failure isolation belong to [plugins.md](plugins.md).

Akuma creation is owned by Akuma itself. Package composition may add a requested
Contract Dispatch and then a requested Alias move. Birth or fork is the leading,
irreversible result: a later Dispatch, Alias, or observation failure is reported
as its own integration stage and never rolls back the Akuma. A Dispatch failure
prevents the requested Alias move; an Alias failure preserves Dispatch. Spawn's
post-birth association waits share the existing acquisition rule: only the
caller's stop bounds either wait, and stopping a wait cannot claim the effect.
A writer's operational retirement failure does not reverse a confirmed move;
its diagnostic stays visible as lag. A contract-free birth is complete and writes no Dispatch. Fork branches from an
explicit answered turn or, when omitted, the source's latest retained answered
turn; it may carry an existing Dispatch relation to its child, optionally bind a
new Alias, and optionally submit an initial prompt after birth and association,
while never inheriting the source's Alias or inventing a provider fork capability. A fork
confirms its child at durable birth without waiting for the Body to sleep. A later launch stop preserves that confirmed
identity and cause instead of reporting an unborn fork. The submitting process
writes spawn wiring after the birth and first-Tell attempt, before optional
answer observation. Dispatch and Alias remain independent cross-product
authority, not child identity. Creation completes only when its requested
association work completes. Later stops retain all independently observed stage
failures in their operation order, including an observation failure after
failed association; none can replace earlier evidence. A first Tell precedes
Dispatch, requested Alias follows successful Dispatch, and requested answer
observation follows association.
Bounded-spawn observation starts only after native validation and child
allocation, with notification suppression for that exact coordinate before
publication and first input. If observation stops there, the ordinary birth
owner still judges that allocation; an unborn diagnostic does not authorize
Dispatch or Alias publication for it. There is no public caller-selected
identity or alternate admission path.

Caller-selected World, Contract, and execution directory are validated before
birth. World proof happens once at the outer boundary. An explicit execution
directory always takes precedence and rejects an invalid selected source rather
than silently falling through; when a caller associates a Contract without an
explicit execution directory, spawn defaults to that Contract's appointed live
managed worktree (refusing if the Contract has no live worktree), and a
contract-free birth uses the effective invocation directory. Exact public
inputs, result fields, and timeout defaults belong to declarations and help.

Filesystem policy belongs to the selected provider's native configuration.
Birth and spawn expose no shared filesystem-grant operation; execution directory
selection remains independent of that policy.

Creation accepts optional explicit caller and initiator attribution, including
prompt-free births and forks. Either kind of caller declaration is
nonauthoritative; the SDK never infers it from ambient process environment.
Fork attribution describes the invoking edge, not the source's caller. Tell and
kill may carry the same optional nonauthoritative initiator attribution; kill
uses it only to exclude that Owner from the cancellation's notification audience. Known
Contract association may travel as observation metadata to birth execution;
Dispatch remains solely the submitting composition's authority. Execution context
uses that known launch association before Dispatch publication, naming it as
launch intent rather than claiming publication succeeded. Later execution reads
persistent association at the composition boundary. Missing or unavailable
association never blocks standalone Akuma execution and never becomes a Contract
fact in Soul.

Creation may opt out of Keiyaku execution instructions without changing
personality, tools, or progress-report availability. Wake retains
that birth choice; fork inherits it and may additionally opt out.

Plugin activation and delivery are external observation, not an Akuma creation
or facade integration stage. Their absence or failure neither alters birth nor
creates an additional public result arm; [plugins.md](plugins.md) owns their
process-local lifetime and diagnostics. Public selection observations explicitly
participate in identified-outcome observation, while association reads and
roster expansion do not. Wait uses its compact final native evidence; Tell and
bounded spawn use exact input-bound evidence in the observing process. Composition never
rereads later state to infer the identity of an earlier observed answer. Ordinary creation answers omit routine stage inventories and repeated input.
A later integration or observation failure retains the born child, exact admitted
input, confirmed association evidence, and ordered diagnostics. Required stops
are distinct from optional warnings; neither conceals independently confirmed facts.
Lack of an input receipt does not prove non-admission; an already admitted Tell
is not safe to submit again. A returned partial Spawn and
an exceptional post-birth stop use the same native creation receipt. Attaching that evidence
throws a fresh KeiyakuError with immutable, directly readable creation or Tell
evidence and the previous native failure as its cause. This preserves frozen
causes and gives independent invocations separate receipts. Public consumers
need no adapter projection or execution capability to inspect that evidence;
an arbitrary foreign error property does not establish confirmed admission.

Ordinary spawn confirms clean birth and, when an instruction is supplied, exact
first-Tell submission through the Akuma owner, without a second birth-readiness
judgment. A prompt-free spawn invents no input or Turn. A child made durable before birth settlement fails
is retained as partial creation, not clean birth. Explicit SDK answer observation
instead watches the first Tell's text answer without withdrawing its admission
at the deadline. Akuma execution owns admission and submission; Library composes
Dispatch and Alias facts.

After a successful spawn or fork has made its new Akuma durable, and outside that
birth transaction, one best-effort inactive-retention sweep may follow. It can
only retire entries that satisfy the Akuma owner's fifteen-day, stopped,
unaliased, terminal-Dispatch judgment under the Alias authority lock and the
private-state publication seat that Dispatch publication uses; it never rolls
back, changes, or replaces the reported birth or fork result. Its final Heart
revalidation preserves a pending Tell observed before removal; Tell admission
takes no shared custody with retention, so an admission immediately after that
read is a best-effort boundary, not an atomic guarantee. Only an in-flight
sweep is coalesced, so a later successful birth can sweep again. List, status,
history, wait, tell, and every other observation path never run it.

## Address, Selection, And Listing

Callers may observe current Alias bindings for an explicit set of complete Akuma
identities through the World-bound composition. This narrow observation validates
and deduplicates the selection, then filters one complete Alias snapshot in its
canonical order. It neither proves Akuma existence nor reads roster, Heart,
Dispatch, Contract, or composite World observation. Missing bindings are empty;
corrupt or unavailable Alias authority remains exceptional. Alias retains sole
mapping authority and supplies the binding declaration.

The Address facet is the sole selector interpreter for Akumas. It resolves
complete Akuma identity, Alias, and glob selection from one frozen owner observation,
and refuses an ambiguous human selector. Akuma itself remains unaware of Alias,
Dispatch, Contract, glob, and repository coordinates. A resolved selector is
not resolved again downstream. A readable Alias remains an Akuma address when
optional Contract composition is unavailable; that degradation stays explicit
in the separate association context rather than concealing the core Akuma.
Address may use the explicit advanced complete library observation for this
frozen expansion; it never becomes a second public catalogue.

Explicit Heart reconciliation addresses one exact Akuma identity or Alias, or
all recognized Akumas in the captured World. It needs no Repo, Contract,
execution custody, or provider startup. A current or absent Heart contributes
no upgrade. An unreadable or unsupported Heart fails an addressed request;
a World request reports each such Heart without suppressing upgrades of its
peers. Reconciliation does not authorize a roster, status, history, or Wait
observation to convert Heart custody.

Selection composes public Akuma handles after address expansion. Plural
selection resolves and freezes identities once, then fans out the same lower
owner operations or one shared set-observation algorithm. Addressed status
projects the native life and current actionable work, adding separate read-only
Dispatch associations where available; it never intersects them into
Akuma state or re-evaluates lifecycle. Native current work and bounded recent detail remain independent of association
enrichment. Exact status uses the targeted Dispatch judgment: an unrelated
bad slot does not make the selected link unavailable, and an obstructed or
unreadable slot is not absent. Debt creation establishes no Akuma
association. Execution history preserves requested
historical content and correlation independently of current associations.
Latest-answer selection keeps the actual answered Turn coordinate beside its full
answer from the same retained observation; a later report, failed or cancelled
Turn cannot replace it. Composition never searches again to infer that coordinate.
Selection defers Tell admission and optional observation to the
[native Akuma owner](akuma-public.md). Wait observes existing Akuma-wide work.
Bounds and cancellation after admission stop observation, not admission.

Ordinary input without native live submission waits for natural Turn completion
and drains in another Turn of the same Body. Failure retains unrelated pending
input for a later ordinary wake. Interrupt on Tell durably admits the
Tell with a request for the current Body to yield, then observes completion
before waking a successor. If completion is not proven, the Tell remains
admitted and recoverable. Kill stops its exact Body without launching recovery.

Input-bound observation without its own outcome returns unanswered when execution
stops, retaining admission. A sleeping Akuma with pending input keeps waiting
unless its invocation witnessed a failed launch or observation reaches its bound.
Tell addresses one Akuma directly. Wait accepts a
caller-selected batch; kill accepts exactly one Akuma selector, which may expand
through a glob to several Akumas.
Cancellation before admission preserves the native reason unchanged. After
admission, exceptional Tell or stop evidence remains directly readable on the
error with the reason retained as its cause. Single-handle and plural or CLI
`wait` name the same Akuma-owned completion judgment in their respective caller contexts. Wait freezes
its subject set at entry in the caller's deduplicated selection order. Kill freezes
its selector's expansion order and retains each member's native stop evidence. An
omitted completion mode is any: the wait returns when any selected member
already satisfies, or comes to satisfy during observation, the existing
completion judgment, and an already completed member counts immediately, so
repeating the same selection can return at once. Explicit all waits for the
entire selected set. The mode changes completion criteria only; it never
changes the frozen subject set, observation retries, or the honest
distinguishing of observed and unobserved subjects. Plural wait retries
transient unreadable members during observation, but final output never
fabricates completion. Wait returns compact final completion observations in frozen
selection order and
does not expose a timeline, live activity stream, current associations or viewer
callbacks. It consumes the native completion judgment without reading Dispatch
or Debt detail; compaction never removes stopped life, pending input, concurrent
failure or unknown observation.
Akuma wait refuses Contract selectors: Contract journal change observation belongs
to the Contract product.
Tell and kill return their primary evidence.
An observed Tell retains its exact outcome alongside admission without changing
what admission means.

`Akumas.list` is one bounded recent-activity roster observation and preserves
the owner's membership, semantic order, and observed extent; it does not count
or reopen the whole roster. It defaults to active and faulted instances and may select active,
settled or all instances using the Akuma owner's classification without
renaming life.
Lifecycle and caller restrictions intersect before the bound; the remainder
refers only to matching instances. akumaName definitions have no lifecycle
selection. Reading it is observation only and never retires an
entry. Its optional caller selection narrows that one World's roster to the
selected caller's directly and transitively descended Akumas; the caller
closure is completed across akumaNames before any akumaName filter, activity
order, and bound, and it never aggregates Worlds or consults a user-home index.
Caller selection observes frozen Souls across the recognized World for each
answer rather than consulting a stored ancestry index, so an unreadable Soul
leaves membership unproven rather than absent. Caller selection follows the
frozen birth attribution; visible Akuma lineage
names the immediate parent independently of that selection. The lower
roster supplies that native membership, order, and extent. The composition owns
the sole public instance catalogue, retaining immediate parent lineage and native
life without current-work or outcome payloads. Unborn and stillborn allocations
retain their allocation evidence and available Contract association. Addressed
and World current-work observation is separate from this thin catalogue and
preserves selected membership when its frontier is unavailable.

One Alias observation enriches even an empty successful catalogue, whose owner
family remains explicit. Alias failure
leaves readable membership and known emptiness intact with explicit catalogue
availability, omitting unproven bindings. An optional explicit Repo supplies one
shared Dispatch observation, without selecting another World or reading attached
Contract journals, Hearts, or Debt boards. Partial Dispatch coverage preserves
proved links and reports that unmatched rows are inconclusive; a failed Dispatch
source makes its links unavailable. No Repo requests no enrichment. Native
roster source failures and whole Git observation or retirement failures remain
exceptional at the catalogue boundary. World composition consumes
the same rows and joins within its own bounded observation and failure isolation.
akumaName definitions are listed by their definition owner through `Akumas.akumaNames`. A World-bound composition uses its captured World as the project
configuration coordinate; standalone catalogue access accepts an explicit
resolved project directory and user configuration coordinate. Omission of the
project coordinate means user configuration alone, never an ambient working
directory or ancestor search. Both faces preserve the same shadowing, bounded
catalogue, and owner-native failures. The catalogue resolves the winning
canonical names before applying visibility or the caller's bound. It reports
the first invalid winner in byte order, even when that definition would have
been hidden or beyond the bound. A shadowed Home definition is observed only
when a Home-scoped base reference needs it. The native name failure is a `KeiyakuError` with a distinguishing code,
available to package-root callers on both listing and spawn, but targeted
spawn resolves only the requested definition and its ancestors. A hidden
definition remains callable by name, and its visibility is never inherited.
The pillars and product compositions expose no cross-product catalogue or
generic listing operation, and no public definition loader. The invocation
facet routes each described catalogue operation directly to its producing owner.
