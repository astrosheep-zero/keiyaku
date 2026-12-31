# Git

Git owns the physical world that carries Contract journals, candidate bytes,
target refs, managed worktrees, and Keiyaku-owned reachability. The journal is
the lifecycle authority; Git is the custody authority for the bytes it names.
Agents own their working content. Git's private topology is not a public
identity, an additional state store, or a source of Contract legality.

Git-custody delivery and explicit Verification use the appointed Git
capability through their local owners. Callers without `.git` custody do not
gain Git access. Private-index capture reads the appointed worktree bytes,
including a real unmerged index, while preserving the worker's index and branch.

## World, Reads, And Publication

One repository and its linked worktrees share one Git world and one private
authority root. A Contract journal identity is independent of unrelated Git
movement. Git resolves the repository and executable once at its outer boundary;
callers cannot replace either through ambient configuration. Filesystem and Git
tree coordinates remain distinct domains.

Every product read receives one call-scoped, frozen Git observation. Product
owners select and decode only their own data; Git supplies object custody but
does not interpret product codecs. Targeted reads remain proportional to the
requested authority, while only a deliberate world read enumerates the whole
world. Extending a selection reads only from the captured root. Frozen Git
evidence can outlive its read scope as plain data, while further object reads
need the invocation's live Git capability. Object reuse ends with the call. A
new semantic attempt captures fresh authority, and each mutable reference is
resolved at most once within an epoch.

Reads use finite native Git commands. Each command and its owned child retire
before its bytes become available to the read. Failed commands and malformed
frames provide no partial authority. A directory's recorded mode cannot prove
the object's actual type. Only valid object evidence establishes a missing or
wrong-type directory, and inconclusive diagnostics preserve the native command
failure. Scope exit awaits all issued reads and retains independent failures.
Latency and transient memory follow the finite batches and selected directories.
Git promises neither a fixed subprocess count nor resident transport, pipelining,
or a separate channel-close stage.

Private-state publication deliberately spends work proportional to the whole
private tree, using the exact immutable base captured by its decision observation.
It preserves every unaddressed leaf and its mode, including unknown authority,
symlinks, and gitlinks. Native serialization may prune empty tree-only directories;
these directories carry no authority. Addressed leaf writes cannot replace an
existing directory or descend through an existing non-tree ancestor, even when
another change deletes that ancestor. Publication never uses or mutates a caller's
index, branch, or worktree, and retires its temporary custody after owned commands
terminate. Independent operation and cleanup failures both remain observable.

Cooperating private-state writers share one repository-local publication seat.
It coordinates writers but does not decide acceptance: atomic compare-and-swap
and exact durable read-back remain the only currentness and unknown-outcome
judges. Worktree capture and immutable integration and placement preparation
stay outside custody, so user filters and hooks cannot stall unrelated writers.
Under custody, the addressed journal head and any selected mutable reference
must still match what the preparation observed, including observed absence.
Custody retains fresh authority, bounded physical safeguards, decision,
companionship, atomic admission, and exact read-back. Checkout following and
conflict projection stay outside it.

Target placement and workspace appointment keep their own outer custody
boundaries. Waiting to acquire the seat has a default bound; Spawn's post-birth
Dispatch instead waits only under the caller's stop, with no independent
acquisition deadline. This does not change any other writer's wait. There is
never a held deadline; a timed-out wait is typed contention, not a broken lock.
The seat is
not reentrant: same-context reacquisition is an invariant failure, not a wait.
The seat creates no queue, fairness promise, daemon, extra retry
budget, per-Contract ref, or lock-derived success, and cannot protect against
uncooperating external writers. Seat retirement reports an independent close
failure and preserves the primary category and full cause of failed work.
The default failure carries both when the caller has no separate evidence sink.
After confirmed publication, an operational lock-close failure is cleanup lag;
programming failures and corrupt authority remain exceptional. None changes
what was already durably published.

Git admission publishes a complete decision offer atomically. Opaque companion
updates may accompany a journal admission, but Git neither decodes them nor
knows their product meaning. A partial publication is corruption. When an
outcome is uncertain, only durable read-back can prove the intended admission;
Git never rebuilds or replays an old offer, parses Git prose, or silently adopts
newer terms or targets. Movement of the addressed journal head or an expected
reference spends only that preparation: the bounded owner retires the attempt
and prepares again from fresh observation outside custody, with a fresh attempt
identity and no replayed offer. An unchanged rejected publication remains a
typed failure.

Confirmed Git reset removes state authority before regenerable topology. It is
local to Git custody, leaves foreign data alone, and provides no backup, trash,
undo, world-wide lock, or reset ledger. A failed reset can retain independently
completed effects and is retried under the World-owned confirmation rule.

## Delivery And Placement

Delivery preview may prepare ref-free candidate Git objects and use a transient
private index. It preserves every ref, the real index, worktree bytes, worktree
registrations, and product authority. This is not a promise of zero filesystem
writes, nor a reservation of the observed target or candidate. Preview never
materializes conflicts, provisions scratch, executes hooks, or performs placement
or reconciliation; real delivery obtains fresh custody and observation. Ref
placeability and registered checkout followability are distinct observations.
Preview retains a checkout's known inability to follow, including its path and
Git diagnostic, without making ordinary checkout lag a placement veto.

Git prepares tenders, target-specific integration results, content identity from
patch-id (not a commit), recorded delivery diffs, and Verification
scratch custody. Explicit verify uses the same prospective integration preparation
and clean-worktree or authorized dirty-capture rules as delivery, without
admitting delivery or reintegration. Preparation conflicts refuse without
materializing a handoff.
It returns mechanical data or typed failures; it does not judge Contract
lifecycle or decode Contract documents. Document bytes used for delivery are
opaque Git inputs, and Git never judges their currentness.

Integration preparation reuses the newest available integration already recorded
for the same Contract when its tree and sole predecessor match the planned
integration. The reused commit keeps its original message and dates; a new
delivery note does not rewrite it. A different tree or predecessor requires a
fresh integration, and an unavailable recorded commit is skipped rather than
blocking preparation. A Git replacement cannot prove that the recorded commit
exists or supply its tree and predecessor for reuse. Reuse creates no additional
identity or evidence authority and does not change which testimony is current.
Evidence captured before delivery applies when a later delivery names that same
integration under the same target selection. Target or candidate movement never
retargets earlier testimony. Explicit target amendment uses the existing
prospective integration and reintegration machinery against the new destination,
not a new worktree or an automatic rebase of worker bytes. Conflicts retain the
same refusal and explicit handoff semantics as target movement; reconciliation
retains the appointed workspace and repairs custody without overwriting edits.
A concurrent target amendment spends an older target-fenced placement or
reintegration attempt; that attempt cannot silently switch destinations while
holding the former destination's custody.

Content identity consumes the complete canonical patch without retaining that
intermediate patch in the caller. A producer failure, consumer failure, or
cancelled transfer yields no identity, even when partial output resembles one.
A failed transfer awaits retirement of both owned commands and preserves any
retirement failure.
For each selected Verification declaration Git materializes the exact captured
integration in an independent clean worktree. Git replacements cannot substitute
another tree for that integration, and mutable execution state from another
declaration or checkout is not imported. Preparation, command execution, and
the decision to retain a failed scene belong to
[verification.md](verification.md); Git owns scratch byte custody, Contract and
requirement association, and physical removal. A retained diagnostic scratch
stays outside candidate content and Git history. Existing private ownership
custody proves its association without another journal fact. Running attempts
neither wait for nor remove one another's execution scenes. A failing check
replaces only its Contract and requirement's retained scene during retirement
under bounded custody, without changing its verdict if retention fails. Other
requirements' scenes remain intact. Terminal cleanup retires all scenes it can
prove no live attempt owns.

Delivery normally requires a clean managed worktree. Explicit dirty delivery
captures the complete non-ignored final tree without rewriting the caller's
checkout; it does not authorize dirty submodule internals. Dirty authorization
and review observations describe the invocation's single immutable capture, not
later live bytes. A later edit is neither included in the captured result nor
overwritten in order to make the checkout match it, and a fresh internal attempt
reuses that capture rather than recapturing the mutable worktree. A captured
merge keeps its parents in the tender; target planning uses the committed
workspace head for ancestry, augmented only by the captured parent of a proved
live Keiyaku handoff, and the captured tree for content. When conflict
materialization is explicitly requested with dirty authorization, Git preserves
the captured bytes as the handoff base and must not overwrite later edits to
project the judged conflict. Review can observe ordinary dirty work without
gaining delivery authority. The candidate's
worktree-content identity changes only with the captured content, not target
movement, reintegration, or diff presentation. A judged conflict changes no
authority unless the caller explicitly asks Git to project that conflict into
the appointed workspace; that projection chooses no resolution and is not a
second conflict judgment.

Conflict materialization has separate private Git custody. Keiyaku records its
receipt before projecting the merge, and only a live operation that presents
the matching unretired receipt is Keiyaku-owned. A projection the native merge
refuses before establishing that operation retires the reservation through the
same handoff owner and reports the judged conflict without claiming a
materialization that never happened. Equivalent parents, trees,
index entries, and worktree bytes never establish ownership. The receipt binds
the materialization to its Contract appointment and live workspace identity;
its carrier and field layout remain private Git mechanics. An unmatched record
with no live operation is disposable custody, while a live operation without a
matching receipt remains foreign.

A Contract destination names the exact incarnation of its appointed linked
worktree. Git proves its registration, reverse association, detached committed
head, and stable physical identity rather than trusting a path or creating a
marker. Replacement, an attached head, or an unsupported operation is not the
admitted destination. Its logical identity is the Contract, not a branch or
private Git path. A fresh child bind starts from that worktree's committed head
rather than uncommitted bytes and checks for uncommitted parent workspace state
outside the publication seat as a nonblocking advisory warning that never fails
an accepted bind.

Targeted placement is serialized per target and claims only when its persisted
predecessor still matches. Once the destination is proved, checkout followability
is not a condition of atomic journal admission and reference movement. Physical
following happens afterward under the target fence, outside the publication
seat. Preview, following, and recovery judge the same exact movement.

Following observes the movement's changed paths, not whole-checkout
cleanliness. An index already at the candidate on those paths needs no
movement and later local edits remain local. Otherwise the index must match
the predecessor there. Native unforced checkout is preferred. If unstaged
edits touch ordinary tracked text files, Git may instead carry them through
a clean three-way merge against that exact predecessor. This never overrides
a repository's choice of a different merge driver. The candidate alone
enters the index; the caller's merged edits stay unstaged. Preparation uses
isolated custody, and application rechecks the index and working content before
writing. Conflicts, staged contact, unsafe conversions and unproven movement
retain the checkout without projecting conflict markers or forcing a reset.
State outside the changed paths -- staged, unstaged, untracked, or ignored
runtime -- is not evidence against following and survives untouched. Mixed
index state is never partially repaired. Preview, following, and recovery
observe native preconditions without refreshing the caller's index. Content
equality alone cannot authorize a forced checkout. Following confirms both the candidate index and the expected working
content; command success alone does not establish completion. Index publication
and filesystem updates are not crash-atomic. Interrupted movement grants no
authority to erase local bytes or assume a new base. Sparse checkouts and
indexes are retained unchanged even when all predecessor files are present;
following never expands them. Foreign worktree
operations and dirty submodule internals that contact a changed gitlink path
are retained. Git alone adjudicates whether ignored or aliased physical entries
obstruct the movement; Keiyaku keeps no separate contact matcher. Unrelated
ignored runtime and cache files do not cause lag. Checkout retention is not an
integration conflict or reversal of placement. A proven predecessor, local
changes and inability to establish checkout state are distinct observations.
Local edits alone never prove lag. ContractHead and journal blob custody
identifiers remain private to ordinary text.

## Custody And Cleanup

Journal facts retain snapshot identities, but are not reachability edges.
Explicit Verification pins its integration in independent attempt custody before
any check. It takes custody as soon as it has selected an existing integration
or minted a new one, before doing further preparation with that choice. A clean
workspace head is reachable from its registered checkout until that head moves;
the attempt pin does not depend on the checkout staying put. The pin survives
scratch retirement and testimony admission. Git's ordinary object expiration
protects freshly written objects until this root is established. Concurrent
forced pruning without the ordinary grace period is outside this guarantee.
Before admitting or reusing
testimony, Git requires positive evidence that the owned pin names the exact
commit object. An unavailable pin or commit stops admission; an object name or
same-value reference transaction is not evidence of bytes. An active
Contract keeps every distinct snapshot named by its admitted Verification
attestations, satisfied or unsatisfied. New testimony and its snapshot custody
publish atomically; reuse confirms or repairs that same custody without a new
fact. Checks without admitted testimony leave no evidence custody. These edges
are derived from the journal, never gate inputs or a second evidence authority.
Terminal release of evidence custody does not remove live attempt custody or
substitute for delivery and landing custody.

Git keeps the tender and integration reachable while a managed worktree or pending
placement needs them, and an accepted target may become a custodian. Refs are
released only after an independent surviving custodian proves the required exact
commit or tender bytes remain available. A disposable Contract worktree head
is not a surviving custodian for a child's exact integration. A Contract
landing preserves independent owned custody with the admission, and cleanup
retains unsealed workspace bytes containing a claimed incoming Contract landing for that worktree incarnation.
Equal content never substitutes for the integration identity. Cleanup never rewrites a target; a target rewrite or
deletion that loses custody retains the owned ref for later observation.

Workspace appointment is owned by [workspace.md](workspace.md). Git consumes an
explicit appointment and never derives, scans, adopts, or persists a worktree
coordinate from Contract identity. Its cleanliness and target-lag observations
are transient, frozen with the relevant target, and never journal facts.

A durable delivery consumes its matching materialized handoff by transitioning
its exact receipt to durable consumed custody atomically with admission; that
proof still names the live operation. Its later retirement changes only the
proved merge-operation metadata: it preserves the real index, including staged
versus unstaged distinctions, and every worktree byte, and removes the consumed
receipt only after that matching effect or a confirmed orphan. A later
reconciliation can replay that retirement after restart. Retrying the physical
effect is safe; an explicit rematerialization may perform the same proved
retirement before making a new judged projection. Foreign Git state, generic
Git-operation recovery, automatic commits, and index- or worktree-rewriting
cleanup remain outside Keiyaku's authority.

Terminal cleanup removes a managed worktree only when its bytes and head are
sealed by the Contract's recorded custody. Unsealed accepted bytes are retained.
For abandoned unsealed bytes, Git may produce ephemeral, ref-free recovery
evidence before removal; it is not a journal fact, retention promise, or source
of later lifecycle authority. Confirmed physical absence permits Place release
independently of any remaining ref custody. Ref cleanup still requires its own
surviving-custodian proof. A retained path or nonredundant ref never reverses an
accepted outcome.

The seal protects tracked and non-ignored candidate content. Ignored,
worktree-local runtime artifacts are incidental to the disposable checkout:
their presence alone does not retain it, and they may disappear with it without
an archive promise. This does not exempt authored content from the seal or
expand deletion authority beyond the managed worktree.

Target-placement fence acquisition is bounded and cancellable without breaking
its current holder. Following rechecks checkout eligibility before letting Git
apply the movement without force. The fence is not a barrier against external
filesystem writers, and observations cannot reserve caller bytes against them.
Cancellation does not replace the expected-reference proof
or undo a confirmed publication. Resolving an uncertain publication uses its
original fact identities and independent bounded observation, not the cancelled
execution channel. A successful readback confirms only the original offer; it
does not authorize replaying that offer's product effects.
