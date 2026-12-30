# Akuma runtime mirrors

Two plugins form one bridge:

- Install `plugin/` as a Paseo directory-source plugin (`keiyaku-paseo`).
- Separately install the Keiyaku forwarder from the World root, then enable it
  in that World's Settings. The core package does not install this observer:

```sh
npm install @astrosheep/keiyaku-plugin-paseo
```

Packages resolve from each World through ordinary Node resolution. User Settings
select the observer without installing it; install the forwarder in each selected
World, including before upgrading an old bundled installation. A missing selected
package reports an activation diagnostic without blocking Keiyaku.

Enable it with:

```json
{ "plugins": { "paseo": { "package": "@astrosheep/keiyaku-plugin-paseo" } } }
```

A present `plugins` namespace is the explicit plugin set. Include a Square entry
as well if that observer should remain enabled.

Ordinary CLI calls capture the host's native identity: Codex `CODEX_THREAD_ID`,
Pi `PI_SESSION_ID`, Claude `CLAUDE_CODE_SESSION_ID`, or Antigravity
`ANTIGRAVITY_CONVERSATION_ID`. Antigravity MCP calls supply the same conversation
via `antigravity.google/conversation_id` in request metadata. The existing external
caller records the provider and session ID; no Paseo session-open env injection
is installed. A complete Akuma parent declaration wins. Multiple nonempty native
host IDs refuse as ambiguous instead of guessing. With no native ID, the existing
`KEIYAKU_EXTERNAL_CALLER` fallback remains supported.

Attachment and read-only recovery share one activation-owned memory index. Cold
demand subscribes to all archived/background entries, then completes every page of
`running`/`initializing` and `idle`/`error`/`closed` before judging identity.
Concurrent callers share discovery; warm lookups use indexed candidates and fresh
exact-ID reads without listing again.

The initial page is partial; its stream covers the filter. Bootstrap buffers updates
and refuses timestamp conflicts. Errors, overflow and connection changes retire
evidence; ordinary demand rebuilds it. Waiters cancel independently. Teardown
awaits bootstrap and releases subscriptions and listeners, including late ones.

Akuma parents match persisted Keiyaku identity and canonical World/AkuId, never
title, cwd, aliases or fork ancestry. Fresh unique parents must remain unchanged
and unarchived. Missing parents are repaired recursively from their frozen callers.
Creation snapshots enter the index and receive fresh validation before child
creation. Membership changes invalidate attempt evidence. Unreadable, ambiguous,
cyclic or deep ancestry refuses without blocking independent runtime refresh.

External parents match `persistence.metadata.provider` (or `persistence.provider`
when absent) plus the native session. Codex, Pi and Claude use
`persistence.sessionId`. Antigravity uses the native conversation ID in version 1
`persistence.metadata.pluginProviderPersistence.data`: `sessionId` for ACP or
`conversationId` for legacy Stream JSON. Conflicting IDs do not match, and the
opaque resume handle cannot substitute for a missing conversation. A custom provider must
retain the underlying provider identity. All matches require one fresh,
unarchived parent. Generic `paseo` attribution never selects a parent.

Creation uses daemon idempotency for canonical World/AkuId and an immutable bare
AkuId title. Successful attachment and ordinary refresh each attempt a bounded
title update on a separate owned client. Titles become `@reviewer (aku/elite/1234abcd)`
or `@audit, @reviewer (aku/elite/1234abcd)`, retaining canonical alias order and
markers; no aliases means bare full ID. Failure warns and closes only that title
client, preserving attachment and runtime refresh. Body-end releases the cached
runtime client. Nothing is queued or detached.

Aliases come from one `Akumas.of(world).aliases({ akumaIds })` snapshot after
complete mirror enumeration, never Kanshi, a bounded roster, or storage decoding.
An unavailable Alias read preserves known titles.

Title sync matches public Keiyaku persistence by canonical World/AkuId, never
title or opaque session ID. It owns presentation, including customized titles,
but only renames: no creation, reattachment, resume, or unarchive. Enumeration
finishes before renames to preserve pagination. Backfill includes archived
entries and retains its existing background scope.

An explicit one-shot title sync can also update existing mirrors:

```sh
cd /Users/astrosheep/Developer/keiyaku-v4
node plugins/paseo/forwarder/backfill-titles.mjs /Users/astrosheep/Developer/keiyaku-v4
```

The script uses the same connection as the forwarder: the local owner socket
published by the ready daemon in `PASEO_HOME` (or Paseo's local default). It
prints only the rename count or an error. No daemon restart, plugin
reload, or agent creation is performed. It owns and closes its connection and
bounds the operation to 30 seconds. Append one full AkuId to limit the backfill:

```sh
node plugins/paseo/forwarder/backfill-titles.mjs /Users/astrosheep/Developer/keiyaku-v4 aku/elite/abcd
```

It lists and renames only, skips correct titles, and converges after partial
failure when rerun. Alias moves emit no signal: each target updates on its next
attachment, ordinary refresh, or explicit backfill. Provider timeline refresh
alone does not rename. There is no alias watcher or background retry.

Completed creation replay does not reattach a detached child or revive an
archived child. Every attachment attempt requires a complete current-connection
index including archived and background mirrors: an existing exact mapping
prevents creation, reparenting, or unarchiving. Unknown and unsupported callers
create no automatic mirror.

Turn-start, Turn-outcome, and Body-end use the same ensure-and-refresh operation:
first attempt attachment using the exact Akuma's retained birth caller, then
independently attempt runtime refresh and title synchronization. Birth and public
status/history/stream reads do not attach mirrors. Attachment failure never
prevents refresh of existing mirrors. There is no polling, retry queue, repair
store, or replayed birth.
Attachment has a four-second local deadline and limits ancestry to 32 identities.
The installed Paseo RPC handler context supplies no caller cancellation signal.
Directory requests and SDK reads receive the local deadline; uncancelable host
refreshes are bounded by waiting only until that deadline, and late reads cannot
start creation. Host creation already submitted may finish after a timeout; it
is not recalled or automatically resubmitted. The forwarder separately bounds
each local RPC hop to 1.5 seconds.

Before a `keiyaku` provider session opens, the plugin establishes and awaits a
Paseo-owned agent-directory subscription. It includes archived and background
entries, but ignores its initial snapshot and any updates until that exact host
agent's provider observation is ready. After the manager registers the agent and
publishes its idle state, a fresh Keiyaku observation updates normal history and
reannounces only a Turn that is still open. This covers create, resume, refresh,
and import; it does not wait for future registration in the hook, replay cached
running state after an unreadable read, duplicate timeline history, or submit
execution. The one-shot subscription is released after handoff and on close,
archive, plugin unload, failed setup, timeout, or a later open replacing it.
The provider advertises `session.can_stop_runtime` and answers false for every
open mirror, including idle sessions; an absent local provider session may answer
true. Host close and archive release observation only and never kill the Akuma.

When a refresh signal has no matching local session, the plugin uses the same
complete directory index, matching only the versioned
provider persistence data's canonical World and AkuId. An archived duplicate still
makes the mapping ambiguous. It does not infer identity from title or opaque
session ID. The unique candidate
is refreshed and rechecked for the same provider identity; terminal outcome and
body-end refreshes skip archived mirrors, while `akuma.turn-started` allows
unarchiving an archived mirror when the Akuma resumes active work. After a final
local-session check, `agent.reload()` asks Paseo to unarchive (when needed) and
reopen the persisted provider session, because Paseo's read-only timeline fetch
serves stored history without resuming a closed provider. The reloaded snapshot's
non-closed status, unarchived state, and canonical identity are verified before
counting `woken`. Concurrent recovery of one exact agent is coalesced, and
`woken` counts only matching open or successfully recovered mirrors. Incomplete
pagination or a missing, disallowed-archived, or changed mapping is not
reopened. Changed exact-ID evidence permits one rediscovery within the deadline;
retired generations cannot authorize late effects.

Create a Paseo agent with `config.provider: "keiyaku/mirror"`, a working directory,
and `config.options` (translated by the client to opaque `providerOptions`, not
model settings):

```json
{
  "cwd": "/absolute/path/to/workdir",
  "config": {
    "provider": "keiyaku/mirror",
    "options": { "world": "/absolute/path/to/world", "akuId": "aku/worker/id" }
  }
}
```

The Paseo plugin requires host version `>=0.22.0`, which supplies provider
runtime-safety negotiation, the owned public directory subscription used for
registration handoff and background mirror discovery through the host's bundled
public client API, and the `addComposerPillItem` / `useWorkspaceLayout` client
surfaces used by the Keiyaku composer capsule and live Kanshi workspace panel. The provider observes
through the public SDK's one pull-backed stream directly in the plugin process:
every frame is a complete latest bounded
window carrying the producer's own coverage metadata, and the next frame is
pulled only after the previous one settles, so slow consumption bounds what the
mirror holds instead of growing a queue. An incomplete bounded window is
distinct from history the producer reports outside retention; projected
sequence holes are not retention evidence; neither notice nor read failure
cancels a Turn. The mirror's own publication comes only from its stream.
Tell and Stop use the same public SDK, not CLI arguments or stdout receipts.
The transport locates the installed package through `keiyaku` on PATH and loads
its declared public entry once. Status and stream use the existing
`Akumas.of(world).akuma(akuId)` handle. Public reads do not trigger attachment, so
model correction and recursive parent reads cannot reenter the attachment RPC.
The transport never mutates the host environment.
The same World and Akuma identity reopen on refresh/resume.

At native agent creation, the plugin reads the exact Akuma status from
`providerOptions`, keeps the native provider as `keiyaku`, and persists a known
model as `config.model`. It removes the `mirror` placeholder when status is
unknown or unavailable and leaves that diagnostic-only condition without
blocking creation. The provider catalog stays `{ "models": [], "modes": [] }`;
this create-time correction is for new or recreated mirrors. Existing persisted
`mirror` sessions are outside the guarantee. The opened session still publishes
its current status through session configuration for runtime observation, with
no live model-change refresh.

Progress reports appear as informational notifications with stable report
identity; they do not start or finish a Turn or constitute its answer.
Surveillance changes appear as informational notifications with stable surveillance identity and do not start or finish a Turn.
Unknown or malformed records with trustworthy identity produce a bounded
incomplete-observation warning, without displaying their payload or blocking
later records. Invalid window or record identity still fails the observation.

Tool records map to native `tool_call` items with actual call, result, exit
status, duration and truncation. Where the installed producer reports a tool
result's own `output`, that text is what run, read and search display; the
diagnostic `message` is only the stand-in an older record wrote instead, so an
honestly empty output is never replaced by its diagnostic. A single-file
`fileChange` whose change carries an observed `patch` becomes a native edit
detail with that file path and its unified diff, a trailing truncation marker
included. Multiple files, and a single change without an observed patch, keep
the fallback detail with the complete change list and the result, so one file
never stands in for the whole operation. The mirror never reconstructs a patch
or write content from the filesystem, Git, or proposed inputs, and absent
producer evidence stays absent. Tool identity is the public
producer's `toolId` scoped by its Turn, so starts and results update one native
item even for identical concurrent calls. An unwitnessed result ends only that
tool's presentation as canceled, with the original `unsettled` state retained;
it never cancels the Turn or invents a tool result. An installed producer that
reports no `toolId` shows an observation notice while the tool is active and a
settled record, without guessed pairing. Thoughts map to reasoning and notes to
notifications. No
pairing by names, arguments or timestamps is used. Intermediate speech maps to
native assistant messages. An answered outcome that exactly replaces the final
narration carries the producer-owned `foldedSaidSequence`; the mirror then reuses
that live speech identity, and Paseo suppresses the identical final upsert. The
adapter never repeats the producer's text comparison. An installed producer that
reports no such linkage publishes the outcome under its own identity instead of
guessing which speech it replaces, so that final text appears a second time.
A durable canceled outcome finishes its exact Turn as canceled without an error
item. External kill and interrupt have this same meaning as app Stop; replay or
reopen treats that outcome as already terminal rather than restarting it. Genuine
failed outcomes still finish failed and display their error.

Messages submitted in the app's Steer mode use one ordinary Tell and never
request an interrupt. Confirmed durable Tell admission is a successful send,
including when immediate delivery is absent or wake fails. Live delivery and
model consumption are best effort. For an active Steer request, the acknowledgement
uses the observed Paseo Turn captured before submission as presentation
correlation, not a new Keiyaku delivery or Turn-binding fact. Publication of racing
history waits until admission is correlated to the optimistic message.

For an ordinary auto prompt, the provider reopens its observation once while
publication is held and uses the freshly observed Tell row matching its admitted
`tellId` to correlate execution. Only that Tell's latest delivery can identify an
observed still-open Turn; neither an unrelated delivery nor the latest open Turn
is a fallback. If the Tell remains pending, its delivery or Turn start is outside
the read, or its delivered Turn has already ended, the send receives admission
acknowledgement without claiming a running Turn. Paseo may then start and complete
its own `command-<clientMessageId>` send-command lifecycle. This only completes
the send command: it does not mean the Akuma answered, completed, or stopped.
Later real Turn starts and outcomes still publish normally. An older Turn left
open by unproven execution loss is not canceled or adopted by the new prompt.
A wake failure retains its diagnostic without turning the recorded message into
failure or adding a pending message UI. Initial retention notices are unchanged.

Only nonblank plain text is supported. Commands, attachments and output schemas
are refused before submission. A host-requested clear of stale permission
prompts is accepted and ignored: Paseo asks for it on ordinary steering, and
this mirror owns no permission requests, so there is nothing to clear. The
returned Tell identity replaces the optimistic message through
`clientMessageId`, retaining one stable history item even when refresh races
with submission. Correlation is in memory
only; reopening reads history and never resends. Missing or invalid admission
receipts, cancellation and timeout preserve an uncertain-outcome diagnostic and
reject that prompt operation to prevent host fallback and automatic resubmission.
Each ordinary SDK request is bounded to 30 seconds; an idle stream frame has no
bound. Cancellation stops waiting and drops
late responses without terminating other sessions' requests. Public reads that
lack cancellation may finish in the plugin process; closing a mirror does not
kill the Akuma. Plugin teardown releases the transport. Provider-side archive is unsupported.

The app defaults to Steer. User-selected Interrupt is explicit replacement and
is outside ordinary message semantics. Service callers that omit the send mode
may default to Interrupt. A Turn transition before the plugin receives the prompt
can still make Paseo reject the presentation correlation after the Tell was
recorded; the tested transition reports the host error without killing or
resubmitting. This integration makes no absolute race-free UI promise.

An explicit Stop calls the public SDK's kill operation through the same
bounded transport. Only a proven stopped receipt ends its captured
observed Turn as canceled; refusal or uncertainty retains its diagnostic. A natural
outcome, including one held during Tell correlation, keeps its own terminal event.
Overlapping Stops share one attempt, and each request receives its own response.
Stop preserves identity, history and session for later Tell. Refresh, close and
plugin unload remain observation-only and never initiate kill.

Opening observes once. Turn-start, turn-outcome and Body-end signals send refresh
hints over one lazy authenticated local Paseo client. Body-end releases that
client. The forwarder requires a Paseo daemon that publishes a local owner
socket (use Paseo 0.22 or newer). It neither falls back to the daemon's external
listener nor reads a connection credential. A failed hop is a single host
plugin diagnostic, not a Keiyaku failure or a retry queue.

A session owns one live observation for its whole life, idle included: the
public stream, pulled one frame at a time. The opening frame of a skipped
history seeds retained state instead of announcing it; every other frame
publishes through the same mirror semantics, including mid-turn records and a
Turn that starts after an idle stretch. There is no interval, no timer and no
idle expiration; an idle frame simply waits for the next change. Session or
plugin teardown releases the subscription, settles the frame in flight and
discards a late one, while ordinary history, Tell, Stop and status requests
proceed beside it. A signal, an explicit refresh, a Tell and a proven Stop all
reopen that one observation and await its current frame, so hints coalesce,
publication stays serial, and a late window can never overwrite a newer one. A
failed or ended observation keeps the previous display, reports the read surface
as unavailable, and is never retried on a timer: only the next explicit refresh
opens a fresh one. Which observation the bridge can open is the installed
package's own capability, exactly like the surface it already probes; a package
without the public stream reports the unavailable read surface rather than
inventing one. Retention gaps and read failures appear as timeline notices, and
a producer record without its own identity is reported as observation and never
paired by guesswork.

Focused tests use mocked transports and stream frames, a fake public SDK package
serving the public read and execution surfaces (frames, Tell, Stop and status), the real
built public package for its stream, Tell and Stop, the installed Paseo compiler
and evaluator running the real plugin bundle through production PATH discovery,
and installed native consumer tests. A package that declares `Akuma.stream` is
exercised through that stream end to end: the real open Turn, a mid-turn record
and a later Turn after an idle stretch, all with no timer in the session.
`KEIYAKU_PUBLIC_PACKAGE` points those same tests at another built package, which
is how a lane whose own build predates their prerequisite proves the streaming
path for real instead of reporting the surface it could not open. SDK transport
capability probes require the existing streaming surface.
They do not update or use
the live daemon/UI. Isolated
native-host evidence and its limits are retained in
`plans/paseo-native-subagent-evidence.md`; Claude 2.1.299's native Bash export was
verified without a model or exporter hook. Tests do not restart the user's Paseo.
Live experiments, if
explicitly requested, must use a temporary `PASEO_HOME` and an unused TCP port.
