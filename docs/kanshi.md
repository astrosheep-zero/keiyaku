# Kanshi

Kanshi is the read-only composite observation of one World. Its immutable handle
captures independent World and Repo coordinates synchronously without I/O;
neither coordinate is inferred from the other. Each board, count, Region, or
addressed Contract read observes fresh owner state rather than a construction-time
snapshot or cache. An unselected Region read lists declared planning regions.
It gives callers a coherent report of Contract, Debt, and Akuma reality without
creating a fourth
product authority. It owns report availability, read-time association,
selection, and the meaning of a composite result; it owns no lifecycle,
permission, persistence, or repair decision.

## Report and failure isolation

Kanshi obtains each section from its public owner and retains whether that
section is present, absent, or unavailable. Successful observations speak through
the observed values themselves; absence and failure retain their own evidence.
An absent World, an observed empty section, a missing selected entity, and a
failed section are different facts. A failed or unreadable section does not
prevent other sections from being observed. A witnessed zero count, including
zero target lag, remains a count; no unavailable count becomes zero.

One report is a bounded read-time observation: its sections and their
observation time describe what Kanshi actually read, not a durable transaction
or an assertion of causality between producers. Kanshi does not reread a
section while formatting it, synthesize history, probe provider state, or
repair an inconsistency it encountered.

The report preserves section failures with their bounded causes rather than
retaining replayable partial reads. Read failure never erases independently
observed peers, and a failed retirement cannot turn unavailable authority into
known emptiness.

Read-time association is enrichment, not a prerequisite for observing either
product. Partial Dispatch coverage keeps proved links and leaves unmatched
Contracts and Akumas inconclusive. An unavailable DebtHolder or Dispatch source
makes its links unavailable, not absent, without failing independently readable
rows. Alias availability belongs to the observation, not to any single Akuma: a
failed Alias read leaves readable Akumas and an observed empty roster intact.
Contract board and addressed reads enrich from frozen association observations.
Holder, roster, and Alias failures remain independent, with their causes, even
when no Akuma row is attached. Shared authority failure belongs to the section
once rather than being repeated for every related Contract.

The World Debt section is a bounded active catalogue, using the Debt owner's
selection before its display limit while retaining the exact readable active
total observed before bounding. It attaches only relationships already
observed for those rows. A selected Contract retains its
explicit DebtHolder observation; it does not discover a collection of owned
Debts. Holder failure leaves that association unavailable while independently
readable World Debt rows remain visible.

The World Contract section retains every readable active Contract in native
recent-journal order, independent of the standalone catalogue's aperture. Each
row carries declared gates in declared order (using the lifecycle owner's
per-requirement judgment, keeping pending applicability distinct from missing,
stale, or denied testimony) and direct prerequisite evidence without reverse or
transitive discovery. Referenced endpoints share the same journal snapshot; only
distinct required journals beyond the active set are read, and an unproved
endpoint stays unknown rather than missing or blocking. Delivered rows retain
the current recorded delivery fact's observation instant from that same journal
observation (reused delivery or later testimony/reintegration/amendment keeps
it; replacement records a new one; undelivered rows carry none). Any displayed
age reads against the report observation time, not a per-row clock or persisted
fact.

Board counts describe the observed Contracts, not requirements. Delivered and
undelivered counts partition membership without making delivery a lifecycle
phase; different kinds of outstanding evidence can count the same delivery.
Skipped journals make membership and its counts explicitly partial, never a
known zero or a claim of complete totals.

The selector-free World report identifies its composite family. The World
Akuma section ranks all readable Akumas by the owner's activity order before
applying its bound. Running, settled, and faulted Akumas compete on recency
alone: recent completions remain visible, and old faults can age out. Every
selected Akuma stays in its own section with its supplied complete Contract
association, including links to terminal or missing Contracts. Failed Contract
or association observation never hides readable peers or establishes an absent
link. Dispatch association does not assert liveness. No priority, responsibility,
or need for intervention is inferred from age or lack of motion.

The standalone Contract catalogue is strictly journal-only and retains bounded
omissions and unreadable records independently. The World Contract board does
not call addressed status or judge checkout conflict or target lag for its
rows; it may perform best-effort read-only workspace diffstat and activity
observations (falling back to recorded delivery diff when unappointed) and fold
in attached Akuma activity so each active Contract carries compact change
volume and last activity without failing the board when a workspace is missing
or unreadable. When Akuma observation is available, World Contract rows keep
only non-settled Akuma associations, including running and faulted Akumas beyond
the Akuma section's bound. An attached Akuma carries its witnessed lifecycle
independently of roster pagination. An attachment without lifecycle does not
establish running. Addressed Contract status retains complete historical
Dispatch links and the exact owner observation across every phase. It enriches
only those linked identities with readable born lifecycle evidence when a World
is present, without enumerating the World roster. Missing or unreadable Hearts
leave the link intact and its lifecycle unknown. Terminal Contract lifecycle does
not erase evidence or establish placement from gate testimony.
Addressed evidence retains each requirement's stable identity and full native
judgment. Current Verification positions supplement those identities for
display. Kanshi does not manufacture aggregate testimony, recompute currentness,
or infer a producer run. Full physical workspace and target diagnostics belong
to addressed status, which requires selection of a single Contract or Akuma
rather than standing in for the board or counts.
Unmerged index evidence remains visible even without a live merge operation;
an unavailable index never proves a conflict-free workspace.
Contract wait observes the journal without enriching it with physical evidence.
Akuma rows preserve the roster's standing surveillance or its diagnostic.
Membership never selects or orders the board. For each visible born World Akuma,
the native semantic frontier and concrete current-action summary derive from
the same Heart observation as the roster facts. Optional recent detail never
controls approval or pending-input evidence. Unborn allocations have no frontier, and failed frontier observation
remains explicit without changing roster membership. The bounded World report
retains owner order, exact readable totals observed before bounding, skipped
counts when unreadable members exist, and whether more rows remain without
supplying a complete selector set.

The separate running-count observation observes the complete owner-classified running Akumas and
open Debts, and counts active Contract journal membership in the observed Git
tree. Contract counting does not decode journals or observe prerequisites,
workspaces, targets, or gates. It never uses bounded catalogue rows as totals;
unrelated detail failures cannot prevent a count. An incomplete membership
observation fails only that count; absence and a complete empty authority remain
distinct. Running counts judge execution seats from each recognized coordinate's
leash first. A free leash proves non-running without reading Heart; a held leash
requires Heart lifecycle evidence to establish birth and exclude killed or hung
Bodies. An unreadable leash or unreadable Heart behind a held leash fails only
the Akuma count. Repo
and World availability are independent, and the aggregate is one read-time
observation rather than a cross-product transaction.

An explicit caller selection changes only the Akuma count to its owner's
readable, proven running-descendant subset in this World.
[Attribution](attribution.md) supplies fleet membership before the Akuma owner
observes execution custody. Notification audiences and provider sessions never
supply membership, and a bounded catalogue is not a total. Unreadable execution
evidence does not poison readable peers; zero means no running member was
proven, not that every physical member was readable. Absent World and failed
enumeration retain their ordinary availability meaning. Invalid selection never becomes an
unselected World count. Omission keeps the exact World aggregate unchanged;
Contract and Debt counts are independent of this selection. Explicitly
unavailable caller selection fails only the Akuma section of the same aggregate
observation, without reading unselected Akuma totals.

## Associations and selection

Kanshi may attach already observed DebtHolder and Dispatch facts to their
corresponding Contract, Debt, or Akuma rows. Those links remain the authority
of Settlement and Dispatch. Kanshi never writes an association, infers one
from names or directories, or uses an attachment as permission to change any
product.

Addressed Contract status also observes which active Contracts directly name
that Contract as a prerequisite in their current terms, whether delivered or
not. This uses the same frozen journal authority as the addressed detail and
does not follow transitive edges, stacking destinations, or historical terms.
The board does not repeat these reverse links. Incomplete coverage preserves
proven links and never establishes their absence. Isolated reverse-read failure
leaves exact status readable, without relaxing its strict reads or concealing
cancellation or shared authority failure. Caller cancellation applies to the
entire addressed Contract observation, not just its reverse enrichment. Neither
direction is a new judgment of readiness, causality, or placement.

Callers may select a complete Contract or Akuma identity, request a
catalogue, or ask the Region owner for declared planning regions and their
intersections. A selection narrows the already described observation; it does
not switch Worlds, broaden into hidden joins, claim touched paths, predict Git
conflicts, or give ownership advice. An invalid or ambiguous selector is a
refusal, while a well-formed unmatched selector is an explicit missing result.

A shared Region selection turns the same frozen active declaration set into
cross-Contract overlap evidence. Each canonical pattern declared by at least
two distinct Contracts appears once with all of its declarers. Distinct
patterns share a group only when the existing Region overlap relation finds
them intersecting and at least one declaring Contract differs across them;
each pattern keeps its own declarers and appears once in that unordered pair.
Self-only overlaps, guessed common paths, and transitive clusters are never
derived. Sides are ordered by pattern with the directional relation relative to
the left side, declarers keep native declaration order, and groups rank by
descending distinct participant count then stable pattern order without claiming
severity. This selection keeps the ordinary Region absence, failure, and
frozen-observation boundaries and adds no worktree probe, path expansion,
persistent index, conflict judgment, or lifecycle change.

The report preserves complete identities and the owner-provided facts needed
to understand current availability, lifecycle, declared evidence, and
association. Composition preserves native catalogue omissions and skipped
journal evidence without re-observing it. Selected detail retains
workspace appointment even when its physical
observation fails. Proved absence, partial coverage, unavailable link authority, and unrequested
detail remain distinct. Counts and ordering are observations, not persisted counters or
new status law. The report has no destructive or mutating operation.

## Presentation boundary

Kanshi defines the semantic content available to the World board and inspection.
[cli-output.md](cli-output.md) decides how that report is rendered for people
or JSON consumers, without rereading authority or removing failure evidence.
Kanshi has no independent text grammar, glyph set, output schema, or terminal
layout.
