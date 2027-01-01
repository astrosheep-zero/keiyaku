# CLI Output

CLI Output owns help composition, shared text/JSON rendering, and process
outcome projection. It consumes typed public values only. It never rereads
authority, recomputes eligibility, currentness, or severity, or turns a display
convention into durable state.

## Design Principles

- **Scan-first hierarchy.** Lead with what changes the next decision: outcome or
  live state, complete subject identity, and actionable verdict or blocker. Keep
  supporting metadata subordinate and omit zero-information noise (empty
  collections, zero-change diffs, redundant `ready` labels on open World Debts,
  non-watching counts on the World board, internal sequence numbers, raw
  document hashes, and internal input UUIDs).
- **Honesty over polish.** Absence, known emptiness, partial readability,
  unavailability, waiting, negative verdicts, and operational failure remain
  visibly distinct. Never collapse an unknown or failed observation into zero or
  empty success, and never emit coaching prose or next-step orders.
- **Copyable coordinates, natural wrap.** Keep complete copyable identities and
  paths wherever they are the answer (and out of board/catalogue rows where they
  are not). Print history and activity sequence coordinates without shell comment
  prefixes so they can be pasted into commands as written. Use one collision-aware
  short Git display and branch-name form in text while preserving full values
  in JSON. Bound previews in source lines and whole graphemes independent of
  terminal width, and let the terminal wrap naturally without cross-row column
  padding or decorative banners.
- **Single semantic source.** Text and JSON project the same owner answer.
  Graphical and host observers consume structured product results or RPCs
  directly rather than scraping CLI text with regexes.

## Help And Process Outcomes

Root help is a compact index of product pillars and workspace utilities. Each
command family owns its purpose and leaf help; leaf help is the sole user-facing
owner of literal invocation grammar. Help is dependency-light, read-only, and
available without a World or input stream, never guessing missing authority
facts. Syntax and input refusals state their exact cause with the smallest
applicable usage and help handles without executing the command or dumping full
help. Explicit help stays complete, including supported invocation coordinates.

Process outcomes use the invocation facet's shared classification; the CLI owns
its numeric exit mapping and never echoes that table in ordinary receipts. An
unsatisfied check verdict answers negatively, while incomplete observation
(unfinished Wait or conflict handoff) remains distinct from refusal, retryable
contention, and operational failure.

Native recovery facts and diagnostics are syntax-neutral. Render a concrete
recovery call only when the surface preserves repository context, addressed
subject, and intent; otherwise show the evidence alone, without inferring a
command from prose or appending capture tutorials that belong to leaf help.

## Marks And Vocabulary

Domain-state marks and refusal assembly each have one shared definition site.
The closed vocabulary distinguishes active/running, open/idle, temporal waiting,
structural dependency waiting, affirmed verdict, denied verdict, attention/fault,
unknown/hung, and termination. Waiting is never absence, and an unsatisfied gate
is never generic attention.

Facts use labeled human phrasing with one shared separator; decorative banners
and generic key-value dumps are avoided, while the World Contract board presents
delivery and declared gates as one compact inline checklist.

Action receipts lead with their outcome mark, past-tense verb (or non-accepted
disposition), and complete addressed identity when known. Admission actions
confirm admission without asserting downstream execution or liveness. Historical
testimony uses bare verdict marks and never asserts continuing motion; only a
redrawable live frame asserts current liveness.

## Receipts And Refusals

Contract-family receipts compose only present confirmed facts in a stable order:
workspace, completed create hooks, and target; semantic term changes,
candidate and integration identities, verification checks, placement, dependent
stops, region overlaps, warnings/errors, and recovery coordinates. Leading
admission and trailing placement stay independent: a failed invocation still
preserves admitted facts, landed movement, retained scratch, recovery snapshots,
and underlying causes.

- **Placement and continuation.** Successful placement names destination and
  before/after movement before its conclusion, with a nonempty diffstat when
  available (empty or unavailable stats add no blank block). Unplaced results
  name their native reason and unmet requirement or prerequisite evidence
  (current position when known, state, stale reason class, and unsatisfied
  summary) without claiming acceptance. Placement receipts append separate
  nonempty groups for confirmed dependent claims and unblocked dependents
  (distinguishing undelivered dependents from gate-blocked attempts) in
  descriptive form without recommending actions. The unblocked group also
  describes newly ready Debts observed after settlement.
- **Verification.** An ordinary all-satisfied run collapses to one summary; any
  reused, unrecorded, unsatisfied, stopped, or retained check retains its
  declaration position, verdict or stop, admission state, and retained scratch.
  Delivery and review never imply a check ran.
- **Akuma actions.** Spawn, fork, tell, and kill share one action-receipt family
  leading with verdict and complete identity (supplemented by aliases). A
  partial Spawn leads with the born child and stopped stage while keeping the
  failed disposition. Ordinary Tell confirms admission cleanly without exposing
  internal input UUIDs or fabricating submission or liveness; an explicitly
  observed Tell reports that exact Turn outcome. Kill preserves per-member
  native outcomes in frozen selection order.
- **Reconciliation.** Lead with the addressed identity when present, keeping
  Contract movement and confirmed Heart upgrades distinct. Report a positive
  Heart upgrade count, or unchanged for a selected Akuma with no upgrade.
  Preserve local failures beside independent completed work.
- **Debt, Region, Settings, Whoami, and Reset.** Debt mutation receipts use
  past-tense titles with changed fields (or unchanged on no-op); Debt show omits
  millisecond precision in text and keeps full precision in JSON. Region overlap
  and shared-region views present patterns, directional relations, and complete
  declarers without asserting severity or code conflicts. Declarations group
  individual patterns beneath their Contract identity so each remains scannable.
  Settings text shows a readable hierarchy without synthetic type counts, using
  reversible terminal-safe escaping with exact names, types, and provenance.
  At declared environment-variable locations, text shows names and available
  provenance only, regardless of their values; JSON preserves the exact Settings
  observation.
  `whoami` leads with self, names requested absence/unknowns explicitly, omits
  Akuma-only detail for non-Akumas, and avoids repeating context matching
  Dispatch. Reset receipts list confirmed removals and retained residue without
  claiming a world-wide transaction.
- **Diagnostics and raw answers.** Diagnostics and recovery text are never
  truncated; evidence stays in producer order without cross-evidence
  deduplication, and optional residue never changes disposition. Exceptional JSON
  shares the owner's failure serialization; model transports render it as text
  without a duplicate JSON block. Raw answer operations return raw bytes when no
  failure, control, or recovery evidence accompanies them.

## Boards, Catalogues, And Status

**World board (Kanshi).** Presents Contract, Akuma, and Debt sections in that
order, sharing one scan-first hierarchy and exact observed readable section
totals before bounding. Separate row blocks consistently and keep omissions and
skipped-record notices subordinate to their section, naming the unreadable
authority. Diagnostic-free empty sections omit their header; a wholly empty
World shows one shared empty state with no timestamp or container. Absent and
unavailable sections remain explicit, and section-level Alias or coverage
failures appear once for the section.

- **Contracts:** one flat native-order list of active Contracts (no delivery
  sub-groups). Each row leads with its full title and board mark (reflecting
  negative evidence, blockers, or pending gates after delivery, and live,
  faulted, hung/unknown, blocked, or idle attached Akuma state before delivery
  without inferring liveness from Dispatch alone). Below follow the delivery
  (with elapsed age against the report instant) and declared-gate checklist in
  declared order, compact observed diff counts (omitted when zero) and elapsed
  activity age, and copyable identity, non-settled attached Akuma links (naming
  fault states), and direct prerequisites. Debt associations stay out of board
  text.
- **Akumas:** native order; each row foregrounds primary alias or complete
  identity with open-Turn timing or lifecycle age, pending-input count, and
  current open-Turn work or approval requests (omitting internal sequence
  numbers and never repeating stale speech or an earlier Turn's outcome under
  non-open rows). Active and faulted rows keep subordinate identity, Contract
  association, nonempty caller watching state, and parent lineage. Settled rows
  omit that context; adjacent clean settled rows form a compact list of
  single-line entries. Warnings and pending input remain explicit when present.
  Sub-second or skewed open-Turn clocks report immediacy rather than implying
  elapsed time. No chat timeline or answer preview appears on the World board.
- **Debts:** native order; rows lead with priority and title, omit redundant
  `ready` on open ready rows, and keep `blocked` and Contract associations
  visible.

**Standalone catalogues (`ls`).** Share the World board's scan-first hierarchy:
lead with a marked title or primary Akuma alias, subordinate complete identity
and supporting facts, and separate row blocks consistently. Contracts present
only journal lifecycle and relevant delivery facts, and Debts use the same row
as the World board. Akuma rosters show caller watching membership when present
rather than non-watching counts. Caller-scoped Akuma lists label indirect
descendants with their immediate calling Akuma when known. Bounded catalogues
mark truncation without inventing counts or continuation commands, keep skipped
records distinct, and name empty surfaces once.

**Addressed status (`status`).** Reads one Contract or Akuma with full ordered
facts. Contract status covers active and terminal phases uniformly: identity,
title, lifecycle, holder, delivery identities, per-requirement currentness and
verdict, separate unmet prerequisites and active direct dependents (omitting
empty directions while keeping partial/unavailable reverse coverage explicit),
workspace/merge/target state, retained issues, and complete Dispatch links.
Text singles out running, faulted, and unknown-lifecycle Akumas and summarizes
settled history; structured output keeps every link. Delivery preview labels
itself dry-run and keeps candidate preparation, standing
evidence, target lag, and checkout followability distinct. Akuma status leads
with the lifecycle mark, primary alias or complete identity, applicable Turn and
clock facts, and caller watching membership when present. The complete identity
when an alias leads, any Contract association, and the canonical execution
directory are indented beneath that summary, above the chronological timeline.
Approval waits keep full retained resources, and pending input, failures, and
warnings remain visible.

## Timelines, History, And Wait

**Chronological Akuma timeline.** Shared by addressed status, running wait, and
paged history. A common rail distinguishes event roles beside copyable activity,
report and Turn addresses. Consecutive entries share their local wall-clock
minute until a gap or day change. History groups by local day with boundary
omissions. A Turn answer takes precedence over an immediately preceding
narration preview that repeats it; the structured facts remain distinct. Clocks
imply no duration. Reports and longer narration, reasoning, or answers wrap
predictably along the rail without breaking indivisible tokens. Diagnostics
hang beneath their event.

Addressed status, running wait, and history by default render the projected
signal sequence and omission counts directly. History can show every logical
event on request. The current action is a fallback for an empty status tail.
A running Turn never ends its panel with an earlier success or cancellation;
failures remain explicit.
Compact tool previews look through shell launchers and leading setup to the
command, favor readable arguments over JSON, preserve copyable file coordinates
and keep success quiet. Bounded prose preserves punctuation and relative
indentation. A waking report is shown once with its authored text up to the
safety cap, in place of its bounded timeline preview when present. Exact
activity recovers retained evidence without preview clipping, including multiline
tool calls and results. Exact answers and reports emit their raw text without
added bytes.

**Contract history.** Immutable journal pages in append order with local
timestamps, optional Dispatch rows with resolved aliases (collapsing same-minute
bursts), compact amendment summaries (changed sections, line counts, metadata),
and subordinate single-line previews of amendment and abandonment reasons,
delivery notes, and review summaries beneath structured headlines, without raw
SHA-256 hashes.
Timeline attribution identifies the immutable Akuma or a shortened external caller,
omitting absent provenance and execution runtime. Unavailable Attribution remains
explicit beside readable rows, as does partial or unavailable Dispatch coverage.
Exact reads present available caller identity and execution runtime beneath core
event facts and before payloads, omitting a redundant same-World path. They
return the full retained historical record without substituting
current guidance; an exact amendment retains its full reason and defaults to
changed metadata and a unified diff against the preceding terms snapshot. The
full historical document is available on request.

**Wait.** Opens no live frame. Preserves ordered native member states, keeping
older settled conclusions distinct from live work, unavailable evidence, and
exact answers. Running members show compact current activity or local activity
failure, distinguishing a quiet observation from omitted activity and adding
current-Turn clocks only on bound expiry. A waiting Contract shows its identity
and known gate judgments compactly. Group summaries appear only when clarifying
multiple members or incomplete observation (reporting elapsed time, not liveness).
Incomplete waits include a copyable continuation when scope, identities, and
selection intent remain preservable, never dropping an unresolved peer on
unavailable evidence.

## Progress And Live Frames

Progress notices are ephemeral process observations of real boundaries, never
simulated progress or a second protocol. Four laws govern them:

1. Durable command output is one final receipt on stdout (plus refusals);
   progress is never durable output.
2. Live progress belongs solely to one redrawable physical row on the progress
   channel and vanishes at completion without altering terminal wrap or leaving
   a synthesized summary.
3. Verification retains bounded stdout and stderr suffixes per phase and emits
   labeled blocks at phase boundaries (stdout then stderr), naming omitted byte
   or line counts, distinguishing observed empty from absent streams, and
   flushing unfinished phases on close without inventing a finish.
4. Off-terminal runs emit no progress chatter; quiet intervals never claim
   liveness or hang.

Terminal cancellation requests stop and waits for the truthful final receipt
preserving all confirmed admissions and failure evidence. Spawn, ordinary Tell,
kill, and wait open no live frame.
