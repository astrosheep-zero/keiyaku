# Plugins

This chapter owns plugin package selection, process-local activation, declared
World-path capabilities, signal delivery, and failure isolation. Plugins are
optional observers of named Keiyaku semantics; they own neither the product
facts that cause a signal nor any public result.

Pi registers native tools reached through codemode, not a Keiyaku MCP server.
The MCP-owned descriptive text, model tool catalogue, and compact result
projection are shared with Pi rather than copied. Both edges invoke the same
invocation facet and preserve its classification and rendering; neither owns
another execution layer. Discovery identifies the package version loaded by
the host, independently of the caller's working directory. Pi retains its
status presentation and command.

Registration alone does not expose these tools directly to the model. Pi
activates a registered codemode capability at session start; when none is
available it warns once rather than falling back to direct exposure. Each call
captures the current session's Owner, invocation directory, and known execution
provider, model, and effort. The invocation facet receives the Owner once for
caller and notification attribution. Inherited identity cannot replace the
current session. Workers remain detached from the Pi session; cancelling
observation or retiring the session does not stop admitted work.

Pi tools and footer share host-context capture and identity selection.
The footer counts readable running descendants in the flagship session's
[Attribution fleet](attribution.md); inside an Akuma it selects that actor's
subtree, not separate native sessions. Tell recipients never establish ancestry.
Caller failure makes
only the Akuma count unavailable, never World-wide. Contract and Debt counts and
the World-board overlay retain their scope. Session replacement fences old
reads; refresh uses one read at a time and coalesces requests. Counts describe
membership, not health or readiness. The board keeps the complete supplied
observation reachable even on a small terminal.

## Host And Graphical UI Presentation

Host integrations (Pi status/overlay, Paseo composer capsule, live Kanshi
workspace panel/popover, and Keiyaku timeline tool cards) are read-only
presentations over the same product authorities as the CLI, never a second
decision layer.

- **Structured source only.** Graphical boards and tool cards consume structured
  native results or structured plugin RPCs directly. They never regex-scrape
  rendered CLI text to recover counts, gate states, or summaries.
- **Hierarchy and restraint.** Compact views foreground subject, live state or
  settled verdict, and warnings/failures over repeating request inputs. Read-only
  observation tool calls stay compact single-row entries; write and dispatch
  cards separate structured receipts from authored Markdown inputs and keep
  identities copyable without cluttering body text.
- **Honesty across viewports.** Graphical boards honor the same zero-noise
  honesty as [cli-output.md](cli-output.md): omit zero-change diffs and empty
  defaults, keep live/faulted associations and blockers explicit, adapt cleanly
  between desktop panels and narrow/mobile popovers, and never infer missing
  arguments, identity, or success from partial or unreadable capture. Neither
  host completion nor successful placement cancels a warning or proves another
  outcome.
- **Shared demand.** Paseo views of the same canonical workspace share live
  observations while subscribed, delivering an active producer's latest
  observation to concurrent joiners. Polling ends once observers leave (after
  any brief client handoff across view switches); client views may keep the
  last observed snapshot as a reconnecting placeholder, but a failed
  observation never stands for a witnessed zero or preserves a previous success
  as current.

## Contract And Selection

Keiyaku owns the closed signal vocabulary and the stable public plugin contract.
A plugin receives a complete signal and only the semantic identities that
signal carries. The contract does not reveal whether a CLI, a detached Body, or
another process produced it, and it supplies neither a continuation channel nor
cross-process instance identity.

Settings remains the sole owner of configuration scope, shadowing, provenance,
and read failure. When the `plugins` namespace is absent, the default Square
observer is selected automatically. A present namespace is an explicit plugin
set; its named Square entry may enable, replace, or disable that observer.
Settings never loads code. A producing process observes its World Settings once
after dependency-light help selection and keeps that selection and its activated
instances for the rest of the process. A later process may ordinarily observe a
different configuration or installed package byte. Runtime loading neither
acquires packages nor discovers arbitrary plugins by scanning dependencies or
process directories. Observers are installed independently of the core package.
The default Square observer is owned by the installed Square package rather than
bundled inside core: Keiyaku resolves it from the host's installed Square
package before falling back to the caller's World, so upgrading Square updates
the observer atomically on the next process without a Keiyaku release. An
optional observer is not a core installation prerequisite: an absent default
Square installation stays silent, whereas an explicitly selected missing package
or an installed Square lacking the observer entry is an activation diagnostic,
not a product failure.

Plugin identity is declared by the activated package and must equal the exact
selected name, which is unique within a process's World selection. Selected
plugins activate independently, with no start or completion ordering guarantee.
Compatibility and instance admission are all-or-nothing: the host validates the
package, its declarations, and the complete activated instance before retaining
it for direct hook invocation with its original receiver. Import, package,
capability, or activation failures produce one attributed activation diagnostic
preserving the underlying cause without blocking other selected plugins.

## Activation And Capabilities

An activated plugin is trusted same-process code, not a separate operating-
system security principal. It may receive only the World coordinate,
configuration selected for it, and the named writable capabilities it declared.
Those capabilities name World-relative plugin custody. Keiyaku validates their
coordinates by spelling and physical location, refuses management custody,
traversal, aliasing, and ambiguous declarations, and creates only the validated
directories. A plugin cannot ask the host to resolve an undeclared coordinate.
This validation is a trusted coordinate grant, not an OS sandbox.

Plugin-owned paths are outside Keiyaku management custody unless an owner later
adopts them. They are not Heart facts, Git facts, Settlement facts, Contract
worktree material, or reset targets merely because a plugin uses them.

An optional execution mirror (such as the Paseo bridge; see
`plugins/paseo/README.md` for operational details) observes through public SDK
APIs over an authenticated local owner connection, never falling back to an
external listener. Mirror attachment and runtime refresh are opportunity-driven
at Turn start, explicit progress report, Turn outcome, and Body end (never at
birth or public reads), with
no persistent index, repair store, or background retry daemon:

- **Canonical identity only.** Parent lookup reads Akuma origin attribution,
  not Soul. Mirrors and parents match only persisted canonical World and Akuma
  identity (or unique, fresh, unarchived native host
  session identity for external callers), never titles, cwds, aliases, fork
  ancestry, or opaque resume handles. Incomplete, ambiguous, cyclic, or deep
  ancestry refuses attachment without blocking independent runtime refresh.
  A shared directory can identify a candidate for navigation. Only the
  requesting caller's current view can establish access to that mirror.
  A caller-requested reopen retains the caller's visibility and write
  restrictions even when the activation owns the host operation.
- **Lifecycle independence.** Existing mirrors (including detached or archived
  entries) prevent duplication and are never reparented or executed by
  attachment. Closing or archiving a host session releases only observation and
  never stops the underlying Akuma. Only Turn start may request reopening
  a known archived mirror. Refresh skips known running or initializing
  sessions. An interrupt racing a mirror reopen is refused for the full
  lifetime of the host operation, even if the requester stops waiting.
  Without a definitive host reply, the activation refuses further reopens
  and host interrupts for that mirror for the rest of its lifetime to
  protect the underlying Akuma.
- **Activation recovery.** The host activation shares a complete directory
  across callers when the host grants that lifetime. Once the provider is
  available, one bounded pass may reopen a unique, unarchived, closed mirror
  with independently witnessed open work and no local session. The pass may
  briefly observe mirrors retiring from the previous activation for closure.
  It never creates mirrors or searches other Worlds. Closing the activation
  cancels unfinished recovery.
- **Aliases stay presentation.** Observers never use aliases for identity,
  routing, or execution authority; they read from narrow World-bound Alias
  observations rather than bounded rosters or composite reports. Mirror titles
  converge to current bindings on ordinary refresh or explicit sync without
  watchers or retry queues; Square cards retain one event-time name snapshot;
  unavailable Alias reads preserve existing titles or fall back to complete
  identity without blocking delivery or refresh.

The Square observer posts finished notification cards directly to the
host delivery ledger. It owns no Square participant, notification artifact,
session attachment, or route for these notices. Existing World artifacts are
unrelated custody and are never read, migrated, rewritten, or deleted by this
integration. Missing attribution stays silent, and optional integration failure
never refuses a native operation.

Confirmed inactive retirement may notify observers after removal and release of
retention custody. The Square observer may end only that exact Akuma's existing
delivery owner, using Square's public identity and captured-generation deletion.
It creates no delivery session and touches no participant seat. An absent
integration or owner does nothing. This is a diagnostic-only opportunity, not a
crash-proof notification, and Body ending, kill, or failed Tell supplies no
retirement evidence.

The submitting integration edge selects an opaque host Owner as optional
initiator attribution. An explicit environment redirect wins, followed by the
supplied invocation Owner; otherwise exactly one native host identity supplies
it, with the external host fallback used only when no native identity exists.
Ambiguous or missing host identity selects nothing.
The Claude child marker does not veto an explicit native session, because ordinary
tool subprocesses also carry it; child-only identity still selects nothing.
Generic Akuma core persists and forwards attribution unchanged and never
reconstructs a parent Owner from a producing Body's environment. Caller lineage
remains separate descriptive attribution.

Reports, terminal Turn outcomes and applicable abnormal Body endings all address
one captured [Heart](akuma-heart.md) audience. Square uses its existing directed
delivery, including its existing Paseo route; the separate optional Paseo
observer only mirrors execution and never substitutes a push if Square is absent.
An unavailable audience contributes no guessed recipient. Birth remains silent.
Full readable notice content remains model-facing text, with generic presentation
facts for receivers. Each recipient owns an independent card under the stable
Akuma/event identity; repeat posting is idempotent. Reports, Turn outcomes, and
Body endings have distinct identities. Each directed notice identifies how
the recipient can unsubscribe from that exact Akuma, independently of alias
movement or the author's message.

Within one activation, same-Body notifications serialize: a committed or
suppressed failed/canceled Turn card suppresses a redundant abnormal Body card
for that recipient alone. Failed posting never claims notification; cancellation
fences handler participation without recalling accepted external custody, and
ledger connections settle asynchronously without retry queues, daemons, or
delivery guarantees.

Activation and handler attempts share a five-second bounded lifetime with their
own cancellation signals; failures are diagnostic-only and never block peer
plugins. A signal shares one five-second budget across eligibility and delivery
(waiting for eligibility never cancels or restarts activation); non-cooperative
work loses participation authority on expiry, and missed signals are diagnosed
and dropped rather than replayed.

## Host Diagnostics

A library host may capture diagnostics through an immutable Akuma composition
capability. It observes only diagnostics produced in that host process, never
remote Body logs, and cannot change public results.
Independent handles may select independent destinations. Local public
observations default to line-oriented stderr; spawn observations keep their
existing Akuma log and additionally notify an explicitly selected host.
CLI output remains owned by its process edge, and Body observations retain
their own log custody. Body execution and spawn composition share one Akuma-owned
best-effort diagnostic log writer; failure to write never changes product results.

Activation remains process-local and is selected once per World. Activation
diagnostics belong to the producer that initiated activation; delivery
diagnostics belong to that delivery invocation. A later host destination does
not replay or inherit earlier diagnostics. A destination that throws or rejects
asynchronously cannot change product results or hold execution custody.
Diagnostics create no persistence, retry, or cross-process callback channel.

A selected plugin may own an invocation-local observation resource. The
requesting edge freezes selected Akuma identities and establishes independent
temporary ledger suppressions before observing or admitting work. Each scope
covers only that Owner's Turn outcomes for its selected Akumas; overlapping
scopes retain independent custody. Renewal extends only still-live suppressions
and reports lost custody diagnostically, never recreating an expired scope.
Completion, timeout, cancellation, decode failure, and partial or late acquisition
all release only that invocation's suppressions after stopping renewal.

A bounded spawn validates its complete native recipe before allocating one child
coordinate. Observation acquires suppression for that coordinate before the same
allocation is initialized, published, and given its first ordinary Tell. No
input-correlation substitute or public allocation hook exists. Suppression does
not prove birth, and cancellation around acquisition leaves judgment of that
same allocation to the ordinary birth owner. Detached and prompt-free spawns
acquire no answer resource. Wait and idle establish only final
snapshot outcomes; Tell observation and bounded spawn establish only the exact
admitted input's outcome.

Established exact Turn observation records permanent exact suppression for its
explicit observer Owner, or the observing execution's selected local Owner.
This applies before or after posting, without reading a notice or answer. No
established outcome invents a suppression. Another Owner, Turn, report, or Body
ending remains independent. Observation never waits for producer notification.
Accepted external custody cannot be recalled. Permanent retention and custody
judgment belong to the ledger, not Keiyaku.

Acquisition shares one five-second lifetime across selected plugins. Caller
cancellation ends participation without diagnosing a plugin failure and preserves
the caller's native cancellation reason; pre-canceled work acquires nothing and
never starts the action. Each valid resource belongs either to the invocation's
final release or to late release after its acquisition lost authority, never
both. Every release has a fresh independent five-second lifetime, even after
acquisition expiry or action cancellation. Acquisition and cleanup failures are
diagnostic-only; cleanup cannot replace the action's result or original error.
Scope release may best-effort dispatch newly eligible cards; expiry needs the
next ordinary receiver or dispatch opportunity and adds
no recovery guarantee. Serving Bodies choose no requester resource or recipient
from ambient parent identity. Core adds no registry or watcher.

## Signals And Boundaries

A process emits each complete owned signal at most once per occurrence and
awaits one bounded delivery invocation across applicable handlers independently
(no process-finally drain, retry queue, persistence record, rollback, or generic
event bus). Handler failure or timeout is diagnostic-only silence that never
alters Heart truth, lifecycle, leash, public results, or later Tell semantics.
Signals expose no provider, lifecycle, Settlement, or continuation custody.

- **`akuma.born`:** attempted on normal birth (spawn and fork, never wake,
  succession, or sealed unborn coordinates) after Soul durability and first Body
  recording, before supervisor or Turn work. Carries frozen origin, caller
  attribution (unknown when absent), recorded Body identity, and known
  initiator/Contract association. Best-effort only; never proves provider
  startup or rolls back birth.
- **`akuma.reported`:** emitted once after durable Heart admission of an
  explicit progress report, carrying its identity, content, time, Akuma/Body/Turn
  correlation, and captured Heart audience. Report custody stays with Akuma;
  unavailable audience is diagnostic-only with no fallback recipient.
- **`akuma.turn-started`:** emitted after Turn start and Tell bindings are
  durable, before provider work, carrying Akuma/Turn identity and optional
  initiator; awaited on the Body's critical path.
- **`akuma.turn-outcome`:** emitted after every durable terminal Turn
  (including later-Tell Turns), carrying the committed outcome (no answer or
  failure reason on cancellation) and captured Heart audience. Native outcomes
  await one bounded attempt before the next Turn; Body control cancellation ends
  the attempt without canceling activation, recalling accepted delivery, or
  blocking provider retirement. Terminal-cleanup outcomes emit in commit order
  before Body-end delivery without holding failure settlement or leash release.
- **`akuma.outcome-observed`:** emitted in the observing process when public
  Akuma reads (status, wait/idle, history, stream, Tell observation, bounded
  spawn; never roster, board, incidental reads, or lifecycle production)
  establish an exact retained answered, failed, or canceled outcome. Knowing it
  exists neither consumes its body nor judges idle; each operation deduplicates
  within itself and delivers concurrent bounded attempts over only its observed
  view (Wait uses compact native evidence without reading answer text). Missing
  or pruned evidence and deadlines invent no identity, decoding failure never
  undoes established observation, and later reads never replay it.
- **`akuma.body-ended`:** emitted after durable Body termination, carrying the
  Akuma, Body sequence, and terminal reason (including hung custody) for that
  Body alone (never an Akuma-wide idle signal). Abnormal endings address only
  their exact captured Heart audience; normal completions notify mirrors without
  a directed card.

The Square observer suppresses only the exact observed Owner and retained Turn
identity; full success notices carry the committed answer, while failed-Turn and
abnormal-Body notices keep readable markers. Missing integration or attribution
stays silent.
