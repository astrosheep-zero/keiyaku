# Akuma Public Surface

This chapter owns the small `Akuma` root product surface and its lifecycle
evidence. Exact TypeScript shapes, field budgets, and rendering belong to
declarations, help, and executable specifications.

The public caller creates through `Akumas` and selects a handle synchronously
without reading. A selected Akuma exposes its identity, status, Tell admission
with optional text answer observation, and lifecycle-only wait, history, and
kill observations.
`Akumas` owns World selection, Alias and Contract selector resolution, Dispatch
and DebtHolder association, and plural selection around this product;
those concerns do not become single-Akuma handle methods. `Akuma` remains
independent of Repo and selector composition. Explicit Heart reconciliation is a
World-bound Akumas operation, not a selected handle observation.

A selected Akuma may record an explicit progress report on its current execution
as observed at admission; it is refused when the Akuma is not executing.
Its result means recorded, not received, and acknowledges only the retained
report's timeline identity. Full authored text and execution correlations stay
in Heart, exact history, and the native report signal; optional notification failure
cannot undo the fact. Reports appear as distinct rows in the same public history
and stream, under their existing sequence and retention meaning. They are not
answers, and neither completion observation nor final-answer selection changes.
An exact retained report is independently readable by its own timeline identity,
even while its Turn is open. That read observes no Turn outcome; a pruned or
wrong-kind coordinate remains unknown rather than selecting other evidence.

A selected handle can observe standing surveillance independently. Born status
and roster observations include it from their own Heart snapshot. A known empty
audience differs from unavailable membership, which leaves the other facts
readable with a diagnostic. Standing proves neither delivery nor lifecycle
and does not enter completion waits.

## One Public Timeline

Status and history follow durable Heart sequence, not timestamp order. Compact
status, running wait and paged history share one bounded event vocabulary.
They omit Turn openings and show a matched tool invocation once, at its
completion's identity and time. Matching uses the native invocation identity
within one Turn; an unmatched start stays visible as unresolved, never proof
of liveness. Narration remains distinct even when it equals a later answer.

Page limits and omissions count these logical events. A cursor cannot split
a known pair or turn a hidden start into evidence of retention loss. Exact
reads and typed stream windows preserve the independent retained facts.
Status and running wait share the latest six logical events of the current
Turn. Each preview keeps its semantic role, time and copyable address separate
from its content, signals clipping and implies no duration. Current work derives
from retained evidence without interpreting preview text.
A born status reports its frozen execution directory and provider, and the
Akuma's one current model. The model is the selection its birth admitted until
the running Body's own native evidence replaces it, and that evidence afterwards.
The admitted selection is configured intent, not proof that a native runtime used
it. An absent model is unknown, never a configured default, a stale session
copy, or a previous attempt's answer; an explicit change whose native replacement
is unnamed returns the model to unknown. Descriptive birth origin, caller,
provider environment, opaque configuration and system prompts remain outside
this actionable status. A standalone handle may retain its frozen birth
observation; composed addressed status answers current work without repeating it.
For an open Turn, current-work status distinguishes an observed native approval
wait from ordinary execution and names the pending action, resources, and tool
when the provider supplied them. The current wait remains visible independently
of the ordinary activity window; an answered request clears it, and a closed
Turn never carries it forward. This is observed work, not a new life state,
permission policy, or a channel for answering the request. Absence of such
evidence never proves that the provider cannot be waiting.

A status reports semantic current work directly from the retained frontier:
an open Turn, pending input, and the latest settled outcome are independent
facts. Their coordinates address retained evidence rather than internal execution mirrors.
A bounded current-action summary prioritizes pending approval, then the latest
unmatched tool start on an open Turn, then retained speech. Input never stands
in for worker action. The open Turn's start and latest worker activity come
from the same observation as its work, without borrowing from its Body or
prior Turns. Addressed status also keeps that Turn's latest report address,
time and bounded preview, independently of the recent detail window. If that
report precedes the window, status pins it in place. It also pins the last
narration before the window that follows any such pin. Only open Turns pin
events. Each remaining interval before the window counts exactly the retained
logical events it omits, even when nothing is pinned. Recent detail does not
decide current work, timing, approvals or input custody.
Status never proves native liveness. Roster activity and Turn-local activity
use the same Heart-owned evidence ([akuma-heart.md](akuma-heart.md)), scoped
to their respective observations.

Status does not infer a file ledger from tool activity. Exact retained tool evidence remains independently readable.

Live consumers may present the native current-work summary as a replaceable
observation, replacing prior work and life facts on each callback instead of
reconstructing a timeline. Status and history are frozen projections, so they
never assert liveness. Native
timeline streams retain their complete windows and ordinary retention semantics;
consumer presentation neither expands nor removes that capability.

Public status, wait, history, and input-bound answer observation may notify
optional plugins when they establish a retained committed outcome identity.
That observation is not body consumption, acknowledgment, or an idle judgment;
its absence or failure changes no Akuma result or fact. Internal reads do not
inherit this observation responsibility. [plugins.md](plugins.md) owns delivery
and operation-local uniqueness.

History pages the same projected ledger and is the sole public execution-history
read. Page boundaries distinguish retained extent, omission and retention loss;
known completeness is never inferred from an unavailable observation. Requested
historical delivery evidence remains exact rather than reconstructed by later reads.
An exact activity read recovers the independently retained fact at that identity.
It creates no outcome, fork point, or durable fact, and never substitutes a nearby
row or another result. Provider capture and retention still bound recovery;
unretained and non-activity coordinates remain unknown.
Addressed status, waiting, and exact or latest-answer history use the same
retained Turn outcome wherever they describe that Turn. Settlement time comes
from Heart, independently of last activity or the observer's clock. An open
Turn has no settlement time. Exact answers include every retained byte, even an
empty answer. Latest-answer selection keeps that exact identity and time from
one read; later non-answer facts do not replace it.
Fork accepts only an exact answered point. Pruned history remains unavailable;
observations fabricate neither cursor nor result nor loss marker.

A Turn without an outcome is current only while its owning Body can still
drive it. A successor, an ended owner, or a free execution seat observed
with fresh Heart evidence establishes local loss for that exact unfinished
Turn. It no longer presents active work or approvals. Loss is not an
answer, cancellation, provider failure, or a new historical event.

A stream observes that same retained timeline continuously: the caller pulls
complete bounded timeline windows, one at a time, instead of asking for a page.
Each emission is the whole latest typed window, never a delta, so a consumer
reassembles nothing and owns no cursor. Its retention and loss evidence keeps
the ordinary history meaning. An initial window always emits; later windows emit only when their content
changes. Windows also identify lost Turns independently of row clipping;
seat release alone can change the observation. A consumer may end the
matching presentation as failed, never a successor. Missing rows, a read
failure or elapsed time supply no such evidence. Observation is pull-driven: the stream reads while its consumer pulls
and retains nothing beyond the current window and one internal reader, so a
slow consumer accumulates no backlog. Complete windows coalesce, and
coalescing is not lossless delivery — intermediate states, and rows outside
the window or pruned before observation, can be missed. The stream exposes no
cadence, cursor, transport, or lifecycle configuration. Ending the observation
— abort, an explicit return, or leaving a `for await` loop — releases its read
custody and timers, whether it is waiting for a change or suspended after an
emission. An end request never queues behind a pull that an idle timeline would
not settle: it ends that pull and releases in the same turn. A hard read
failure ends the stream with that error, and an unborn
identity fails with the existing unborn refusal. `history` remains the
paginated execution-history read, and single and plural `wait` remain completion
observation.

## Handles And Lifecycle Evidence

Birth observation distinguishes an allocated coordinate from a confirmed child.
Only matching durable birth evidence supports a child result. An unborn stop
names the retained allocation and distinguishes a proven seal from unresolved
custody; neither is a born handle. Waiting for a prepared birth Body to settle
is a separate observation. Cancellation of that wait keeps the confirmed child
and stops before first input admission; it does not stop the Body.

Handle selection captures its launch hosting for the resulting handle.
Detached execution is the default; an explicit in-process choice runs future
locally launched Bodies in that calling Node runtime. This does not select an observation bound, persist in Soul, or relocate existing
execution. Shared-host lifetime and cancellation belong to
[akuma-execution.md](akuma-execution.md).

Native selection or birth may capture an immutable host diagnostic observer
for the resulting handle. This observes plugin diagnostics produced by the
handle's host, never remote Body logs. It is not routing, lifecycle authority,
or persisted state, and later mutation of caller options cannot replace it.
Diagnostic failure never changes a product result; [plugins.md](plugins.md)
owns diagnostic destinations and producer custody.

Selection over an already resolved World and identity is synchronous; every
operation that reads Heart, leash, or filesystem state is asynchronous. The
surface contains no owner, born, Turn, spawn, fork, receipt, ledger,
provider-event, or process-signaling handle.

A Tell is the admitted message. Ordinary Tell acknowledges that admission
without needing submission confirmation or waiting for an answer. It names a
Turn only when that input's exact association was already witnessed. Pending
submission alone is neither failure nor proof of progress. A control or wake
stop keeps known admission and control evidence and the native cause, without
exposing Body identity or promising that pending work cannot advance.

A proved missing frozen execution directory refuses new input with the exact
Akuma and directory on a coded `KeiyakuError`. Distinguished Akuma failures use that same public error
class, preserving their owner evidence and category.
When that directory instead disappears after admission and the exact input is
proved undelivered, the wake receipt retains the diagnosis. Status and Wait
observe the settled input as no longer pending without inventing a Turn.
Tell may observe the exact retained text outcome; without a caller-supplied
bound that observation has no product time limit. Ending observation does not
retract input. The first input of a Spawn is admitted only after
clean prompt-free birth; later submission or observation failure does not
withdraw that input.

Ordinary Tell uses native live submission when available; otherwise its input
can drain in another Turn under the same Body. Failed execution
leaves unrelated admitted input pending for a later ordinary wake. Interrupt is
a flag on Tell: it atomically admits the Tell with a request for the
current Body to yield, then observes completion before waking a successor. If
completion is not proven, the Tell stays admitted and recoverable; cancellation
after admission stops observation only. Kill is the pure stop and launches no
successor.

Wait observes the native Akuma completion judgment, optionally within a bound.
Actual running work keeps observation open. A sleeping Akuma waits only when
it has witnessed durable pending input: this is incomplete but neither a
running Turn nor a running activity tail. Stranded, killed, hung, or untidy
execution ends observation even with pending Tell; retained input does not prove
execution can advance it. The evidence distinguishes a stopped cause from a
settled Turn and keeps a relevant earlier conclusion separate from new work.

One native observer serves standalone, plural, and invocation waiting, keeping
ordered identities and distinguishing missing authority from unavailable reads.
Lifecycle-only waits do not decode retained activity. A requested running tail
selects only a bounded membership of the witnessed current Turn before decoding;
it is not a full status observation or an exact answer. Activity failure stays
local. Actual expiry of a positive bound can return witnessed Turn timing for
still-running members. A zero-bound snapshot, completion, report wake or caller
cancellation does not supply timeout evidence. Expiry does not authorize another
read; evidence already witnessed remains usable. If expiry prevents a fresh life judgment, a retained
outcome already verified for that identity remains separate from the unavailable
current observation.
Kill distinguishes local closure after loss or hung custody from a proven
controlled stop. Interrupt still requires proven handoff. These observations
preserve the original failure and available evidence; the surface does not prescribe the
flagship's next action.

Input-bound answer observation shares the execution-progress judgment, but never
substitutes another input's outcome. A failed wake retains its diagnostic and
log coordinates alongside any exact outcome. Without an outcome, stopped
execution retains the input and supplies no answer. An exact canceled Turn ends
answer observation even when successor work is already running. Cancellation
retains its own outcome identity with no answer or fork point. An invocation's unsettled wake
preserves its launch gap; an explicitly failed wake
ends waiting when no execution is running and retains its admission diagnostic.
Unexpected wake rejection remains an exceptional failure, not a fabricated
provider outcome. An exceptional Tell retains its already witnessed exact
terminal even when a callback or retirement fails. Observation neither retries
nor changes Tell facts. Without
invocation-owned wake evidence, sleeping execution with pending input retains
the conservative pending-input wait rather than guessing that launch has failed.

Lifecycle observation must not manufacture an unclean end by combining old
running evidence with a Body's later leash release. A free-seat judgment uses
fresh Heart evidence protected against succession for that bounded observation;
it neither mutates lifecycle facts nor retains execution custody afterward.

The native roster is an internal bounded recent-activity observation. Its order
is the later of each readable Heart's life and
activity evidence, with complete identity breaking equal activity and
untimestamped rows following timestamped rows. A lifecycle-selected roster uses
the Akuma owner's execution, fault and settlement classification before bounding, together with
any caller selection. The observation says whether another readable matching member
lies beyond its bounded result without claiming a total or a frozen continuation.
It observes native life and activity without loading history. World composition owns Alias and association enrichment; composite current-work observation is separate from the roster. Ordinary roster observation omits the
birth recipe. Recognized
unborn or stillborn allocation state remains visible; a hard direct-read failure
may omit that roster row without suppressing readable peers and without
inventing a per-row diagnostic. Status and roster never re-evaluate provider
capability or turn provider evidence into new lifecycle facts. An explicit
advanced library observation may read the complete roster for callers whose
semantics require a frozen set; it is distinct from ordinary bounded observation
and never becomes a catalogue command.

The roster also answers one caller-scoped question inside the same World.
Given one frozen caller coordinate — an external integration or an Akuma in this
World — it returns the directly spawned Akumas and their transitively descended
Akumas. Only frozen Soul caller edges are followed; fork origin is not a caller
edge, and absent attribution is never inferred. The complete caller closure is
computed across every akumaName before a requested akumaName narrows it, then
presented in the same semantic activity order and bound. Each answer observes
frozen caller edges directly from Souls; no persistent ancestry record stands
beside Heart custody, so observation neither repairs nor writes one. An absent
Soul is unborn evidence, an unreadable Soul is uncertainty rather than absence,
and a readable downstream edge cannot bridge an unreadable one above it.
Unprovable members are omitted honestly without claiming there is nothing more,
and unborn or stillborn allocations never enter a caller-scoped set. A failed
lifecycle read is uncertainty about that row alone and never erases the already
proven Soul edge beneath its descendants. A member whose Heart is reclaimed
after its Soul proved the edge is omitted rather than reported as unborn, and
leaves the observed extent uncertain. An unreadable recognized Soul leaves
the observed extent uncertain because it could be a missing part of the selected
tree.

A caller-selected running count follows the same unbounded tree. Only proven
Soul ancestry and readable running life increment it. Sleeping or life-unreadable
ancestors still connect descendants through readable Souls; unreadable Souls
block only unproven paths. Direct Souls, never a stored record, prove membership.
Zero may include skipped entries; failed enumeration is unavailable.

## Boundary

Provider observation is defined by [akuma-provider.md](akuma-provider.md); Heart
owns durable facts and projection by [akuma-heart.md](akuma-heart.md). Package
selector and cross-product composition belong to [public-akuma.md](public-akuma.md).
CLI rendering and Kanshi consume this surface without reconstructing its law.
