# Akuma

An Akuma is a summoned agent the flagship can spawn, observe, steer, and collect.
This chapter owns its identity, birth, life, akumaName admission, placement, and
execution/provider boundary. Processes come and go; the Heart remains its
durable authority.

Heart owns durable facts; each product owner judges its own operation legality.
Keiyaku has no separate product-action permission authority. Native provider
sandbox, headless, filesystem, and network policy remain with the provider
boundary.

## Identity, Birth, And Life

An Akuma has one complete public identity in the Akuma family defined by
[model.md](model.md). akumaName names are bounded canonical human identity
segments; Alias uses the same name admission. The bound applies to new names,
not the readability of existing identities. Physical topology is its private
structural projection, not a second identity. Atomic allocation prevents reuse; an occupied or sealed
coordinate is never adopted as a different Akuma. Complete native input
validation precedes allocation. A bounded observer may know the allocated
coordinate before birth so it can suppress duplicate notifications, but only the
ordinary birth owner initializes and publishes that same child. Cancellation or
failure preserves the allocation's existing leash and seal judgment; observation
never adopts, reuses, or silently recreates it.

Soul is the immutable birth snapshot: identity, admitted akumaName/provider
recipe, execution cwd, origin, optional declared caller, and the choice to omit
Keiyaku execution instructions. That opt-out changes
neither personality nor capabilities and remains frozen across wake and resume.
Caller attribution is independent of origin and fork lineage. It names either
an Akuma in its World or an external integration identity; absence is legal
for both existing and new births. Attribution is not authentication and never
changes Contract testimony or admission authority. A
Body is the one live driver, holding the exclusive leash for its lifetime. The
leash is the sole execution-seat and liveness authority; Heart owns durable
facts. Live process custody is a handle held by the spawning Body or adapter,
never a persisted process description. No successor reconstructs its
predecessor's process authority.

Birth is proved by a readable Soul matching the allocated identity. A different
identity or unreadable authority is a hard failure, not evidence of absence.
Direct, prepared, and fork births use the same publication judgment. Observation
is bounded; launch completion and elapsed time are not birth or closure proof.
When observation stops, publication rechecks durable evidence before asking only
its still-live unborn launch to retire. It bounds that wait and releases its
handle without claiming provider closure or stopping a shared host. Once birth
is confirmed, stopping observation does not cancel the child.

Only a Seal under the leash proves fenced unborn failure. Publication can seal
only under the ordinary absent-Soul judgment. When custody or authority cannot
establish a verdict, the allocation remains unresolved at its original
coordinate for a later ordinary judgment. Neither exit nor age can seal it,
and no blind cleaner adopts, retries, or removes it. A sealed coordinate can
never be born.

Filesystem policy belongs to the selected provider's native configuration.
Explicit provider configuration remains part of the frozen birth recipe across
wake and fork; later definitions or Settings changes affect future births only.
This recipe does not snapshot native defaults or external configuration files.
Existing retained provider configuration remains ordinary configuration, without
provenance inference or rewriting.

Life is derived solely from leash and latest Heart evidence. A live Body is
running; an explicitly completed one is asleep; an unsuccessful one is stranded;
a witnessed stop is killed only while that Body remains latest. A free seat
without an end is untidy, including birth before the first Body. A failure
to retire provider custody is hung. Neither local loss nor its acknowledgment
proves that external work stopped. Hung evidence permanently prevents succession;
ordinary wake may succeed an untidy Body without a pending interrupt barrier.
Stopping preserves Soul, sessions, history, and pending tells.

Active execution and unresolved birth are distinct from both faulted
departure and quiet settlement. The default roster includes active and
faulted entries so unresolved faults remain visible without counting as
running. Explicit active selection excludes faults; settled selection covers
sleep, a witnessed stop and sealed birth failure. An observer protecting a
free seat is not execution. Membership does not authorize recovery or deletion.

## Inactive Retention

The default retention age for an inactive Akuma is fifteen days. No setting,
command, timer, daemon, persisted schedule, or new lifecycle state introduces
it. Semantic age is the later durable life or activity instant already retained
by Heart, never directory metadata; a missing or unreadable instant never proves
staleness. Unborn and stillborn allocations are outside this policy.

Only a born, readable, stopped entry can be retired. A held execution seat, an
admitted pending Tell, a current Alias binding, or a Dispatch association whose
Contract is not terminal keeps the Akuma. A Contract in `claimed` or `abandoned`
is terminal; every other phase, a missing Contract, and any failed, corrupt, or
unavailable Git, Dispatch, or Contract observation keep the candidate.
Unrecognized bytes and noncanonical run directories are never adopted or
removed.

Before removal, the final judgment holds the Alias authority lock and, in a Git
World, the same private-state publication seat Dispatch publication uses. Alias
and Dispatch observations are read under that custody and removal happens
before it is released, so a new reference cannot commit between the final
judgment and deletion. The last step under that custody re-reads Heart: an
admitted pending Tell, a changed life, or a changed age retains the entry. Tell
admission does not take that cross-authority custody, so a Tell observed by the
final read is preserved while an admission immediately after it is a documented
best-effort boundary rather than an atomic guarantee. A busy authority also
retains the candidate. Dispatch and Contract observation uses the World's Git
repository; a World without one has no Dispatch authority.

Retention is a best-effort maintenance pass triggered only after a successful
spawn or fork has made its new Akuma durable. It runs outside the birth
transaction and never changes, rolls back, or replaces that birth result. List,
status, history, wait, tell, and every other observation path never retire
bytes. One sweep removes only recognized per-entry custody, never signals or
kills an execution process, and a candidate failure never affects another
candidate or the operation that triggered the pass. Without a later successful
spawn or fork, eligible entries simply remain. Only positively confirmed inactive
retirement supplies an optional retirement observation. It is not inferred from
Body settlement, kill, a missing World, or failed input, and failure to notify
neither restores nor changes Akuma custody.

## akumaName And Placement

An akumaName definition is spawn-time personality and provider configuration. Public callers select it as `akumaName`; no second configuration vocabulary appears on the CLI, SDK, or MCP face. Its exact
Markdown grammar is edge detail; admission rejects malformed, unknown, or
unsupported provider input before allocation. Later definition or Settings edits
change only future births. A definition file joins the catalogue exactly when
its stem is one canonical name under [model.md](model.md); when the spelling
rule widens, previously inadmissible files become live akumaName definitions unchanged. A missing native resume promise never authorizes
reconstructing one.

akumaName definitions are configuration kept apart from World runtime custody.
Project definitions are eligible for version control. Definitions may come from
both the current project and Home. A project definition shadows a Home definition
with the same canonical name; Home remains the fallback when the project has no
definition. This precedence applies only to spawn-time definition configuration
and never changes World runtime custody, Heart evidence, or leash ownership.

An akumaName definition may inherit from one base. A project definition looks
for its base in the project first, then Home. A Home definition can only inherit
from Home, even when a project definition reached it by fallback. Both listing
and birth resolve this relation the same way. Explicit child selections override
inherited values; an empty child body inherits both the personality and its
prompt mode, while any nonempty body, including whitespace, supplies both anew.
The base relation is not itself a durable fact of the Akuma or a public spawn
input. Later file edits affect only future loads.

An explicit base is never silently ignored. Missing or malformed bases,
invalid inherited data, a repeated name anywhere in the chain even across
scopes, and a resolved definition without a provider refuse before allocation.
Definition failures distinguish absence from invalid or unreadable material,
identifying the failing name, relevant paths, and full base chain when one is
involved. Invalid authorship reports an actionable reason and preserves the
underlying failure when available.

All worktrees of one repository share one Akuma World, roster, Alias authority,
and Heart storage. Soul cwd is execution input, not World identity. Contract
association never supplies that input: an explicit execution directory wins,
and otherwise the effective invocation directory stands. Akuma state lives in
the World rather than a Contract worktree, so ordinary worktree cleanup cannot
erase it. Home supplies akumaName configuration only, never runtime authority.
The accepted risk of force-cleaning repository-local management state is not
hidden by a second store or automatic defense.

Caller ancestry is observed directly from frozen Souls for the answer that needs
it; no persistent lineage record stands beside Heart custody. A caller-scoped
roster observes frozen Souls across the recognized World to establish its extent,
while a caller-scoped running count may limit direct Soul observation to the
ancestry needed to prove its running descendants; no file timestamp or stored
edge substitutes for direct Soul evidence. An absent
Soul is unborn evidence, an unreadable Soul is uncertainty rather than absence,
and a readable downstream edge cannot bridge an unreadable one above it. The
observation neither repairs nor rewrites Heart or Soul bytes. Confirmed World
reset still recognizes the retired lineage-record file names as known custody
and removes them with the rest of known Akuma custody; unknown bytes remain
foreign.

Confirmed World reset stops and retains each recognized Akuma's leash through
deletion of its known custody. It removes only known management material and
preserves unknown bytes; unsupported historical Hearts remain reset custody but
are not opened through current Heart interpretation. Failure to prove stop or
complete deletion retains custody for retry.

## Dependency Direction

One Akuma owner implements creation, admission, observation, and lifecycle. The
standalone identity handle and plural selection are faces over those same
algorithms rather than parallel orchestrators. That owner reads only Heart, leash, provider, akumaName,
Settings, and filesystem state; optional Alias, Dispatch, and Contract
associations are composed after its values by the World composition that owns
them, so a standalone operation still works when those optional authorities are
corrupt or unavailable. Its roster supplies native membership, semantic
activity order, and observed extent, and the upper composition attaches Alias
context without counting or reopening the board.

The public surface composes identity, akumaName, Heart, Body, provider,
publication, and Settings. Body drives providers and writes typed Heart facts. Provider adapters depend on the provider-neutral boundary, never
on public or lifecycle projections. Kanshi consumes public values only.
Inactive retirement follows the same split: the Akuma owner reads Heart, leash,
and filesystem state and removes recognized custody, while the World
composition supplies Alias and read-only Dispatch and Contract associations.
