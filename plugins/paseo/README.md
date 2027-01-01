# Keiyaku Paseo Plugin & Runtime Mirrors

Two plugins form the Paseo integration (governing product invariants live in
`docs/plugins.md`):

- Install `plugin/` as a Paseo directory-source plugin (`keiyaku-paseo`, host
  version `>=0.22.0`).
- Separately install the Keiyaku forwarder in each World root and enable it in
  that World's Settings:

```sh
npm install @astrosheep/keiyaku-plugin-paseo
```

```json
{ "plugins": { "paseo": { "package": "@astrosheep/keiyaku-plugin-paseo" } } }
```

Packages resolve from each World through ordinary Node resolution. A present
`plugins` namespace is explicit, so include a Square entry if Square should stay
enabled. Missing selected packages report an activation diagnostic without
blocking Keiyaku.

## UI Surfaces

All Paseo graphical surfaces read structured data directly from Keiyaku's public
SDK and structured plugin RPCs (never regex-scraping rendered CLI text):

- **Composer capsule & mobile popover**. Client surfaces for the same
  workspace share one activation-owned store (`keiyaku.kanshi.counts.watch`
  plus `keiyaku.kanshi.board`) with a brief release grace across agent and
  popover/panel switches and a bounded in-memory last-seen snapshot so views
  paint immediately without flashing blank. On the server, each canonical
  workspace directory shares one 10-second count poll and at most one SDK read
  at a time, pushing the active producer's latest observation immediately to
  concurrent joiners and stopping polling as soon as the last subscriber
  disconnects (no server TTL cache). The counts RPC retains its numeric fields.
  Fields listed in `unavailable` have no observed value, even when the
  placeholder is zero. Any failed observation or closed/errored subscription
  clears cached success and marks the capsule with `!` (or shows the board
  error immediately). Polling continues when a workspace temporarily
  disappears. The popover links to a unique unarchived mirror when the host
  supplies navigation (0.23.2+) and the caller can fetch that exact mirror.
- **Live Kanshi workspace panel (`useWorkspaceLayout`)**: shares the same
  workspace board store and `readKanshiBoard` RPC as the popover, keeping full
  titles, delivery and gate checklists, non-zero diff stats, live/faulted
  attached Akumas, direct prerequisites, copyable identities, and explicit
  section diagnostics. Open it with `/kanshi` from a workspace composer or
  from the Command Center.
- **Keiyaku timeline tool cards**: recognize both CLI invocations and native
  `keiyaku_tools.*` / `keiyaku_*` calls. Read-only observation verbs stay
  compact single-row entries; write and dispatch verbs present structured
  receipts beside rendered Markdown inputs (`Terms`, `Edits`, `Review`,
  `Chapter`, `Note`, `Prompt`) with copyable IDs floated on section headers.

## Caller Matching & Mirror Attachment

CLI calls capture native host identity (`CODEX_THREAD_ID`, `PI_SESSION_ID`,
`CLAUDE_CODE_SESSION_ID`, or `ANTIGRAVITY_CONVERSATION_ID`); Antigravity MCP
calls carry `antigravity.google/conversation_id` in request metadata. A complete
Akuma parent declaration wins; multiple conflicting native IDs refuse as
ambiguous; `KEIYAKU_EXTERNAL_CALLER` remains the fallback when no native ID is
present.

Attachment and recovery share a complete in-memory directory including archived
and background agents. On Paseo 0.23.2+ the activation's `server.paseo`
maintains the directory and runs authorized reloads so the interrupt guard
survives RPC timeout and caller disposal. Creation and mirror visibility
checks use `context.paseo`. Caller-requested reloads require `workspace.write`
when the host provides account permissions.
On 0.22.x the caller client supplies both the directory and reloads. Board and counts
reads never attach, reopen or repair mirrors.

- **Plugin reload**. After the host publishes the `keiyaku` provider, one
  recovery pass checks up to four mirrors concurrently for up to 30 seconds.
  On 0.22.x the first mirror RPC or Keiyaku creation/open hook starts the
  pass. The same directory stream watches non-local running or initializing
  mirrors for up to five seconds while the old provider retires. Each agent
  gets at most one attempt. Recovery requires a unique, closed, unarchived
  mirror with a canonical identity, an open Turn witnessed by the SDK and
  no local session. It never creates mirrors. Plugin shutdown cancels
  the pass.
- **Forwarding**. Turn start, explicit reports (`akuma.reported`), Turn
  outcome and Body end each attempt attachment and refresh (1.5 seconds
  per RPC, four seconds per host operation, ancestry depth 32). Reports
  close their own connection. Body signals share a connection until Body end.
  Attaching a child never reopens its parent. Alias movement
  (`akuma.alias-moved`) uses short-lived rename-only RPCs for the new and, if
  present, displaced Akuma; it does not attach or wake mirrors.

- **Akuma parents** match persisted canonical World and AkuId; missing Akuma
  parents are repaired recursively from frozen birth callers.
- **External parents** match `persistence.metadata.provider` (or
  `persistence.provider`), resolving custom providers through Paseo's `extends`
  hierarchy, plus native session ID (`persistence.sessionId` for
  Codex/Pi/Claude; `persistence.metadata.pluginProviderPersistence.data`
  `sessionId`/`conversationId` for Antigravity, never opaque resume handles or
  generic `paseo` attribution).
- **Registration handoff & recovery**: a fresh mirror holds its opening
  prompt and early activity until Paseo registers the session, then publishes
  them once in retained order without restarting settled Turns. Persisted
  sessions keep their existing history; the one-shot registration handoff
  reannounces only a still-open Turn. On refresh without a local session,
  `akuma.turn-started` may unarchive and `agent.reload()` a unique archived
  mirror to resume live observation. All other signals skip runtime refresh
  of known archived mirrors. Paseo's `reload()` unarchives unconditionally.
  A manual archive racing the start of reload can still be undone by Paseo.
  Refresh skips running and initializing sessions. A session that opens
  during reload refuses interrupts until the host confirms success or
  rejection, even after a refresh timeout. Without a definitive host reply,
  the plugin refuses interrupts and further reloads for that mirror for the
  rest of the activation, so a late interrupt cannot stop the Akuma.
  `session.can_stop_runtime` answers false for open
  mirrors; host close/archive releases observation only and never kills the
  Akuma.

## Mirror Titles & Backfill

Creation keeps the request independent of the title for daemon idempotency on
canonical World/AkuId. After admission, the server resolves the initial title
from `Akumas.of(world).aliases({ akumaIds })` (`@reviewer (aku/elite/1234abcd)`
or the bare full ID on an empty or unavailable read), unless the caller gave a
title. Attachment, ordinary refresh, and Alias moves use the shared server
index to find a unique mirror by identity without scanning the daemon roster
again. Existing titles are updated on Paseo 0.23.2+; Paseo 0.22.x skips live
renames. Title-only sync can rename archived mirrors without unarchiving them.
An explicit one-shot backfill script updates existing mirrors over the daemon's
local owner socket (30s bound, rename-only):

```sh
node plugins/paseo/forwarder/backfill-titles.mjs /Users/astrosheep/Developer/keiyaku-v4 [aku/elite/abcd]
```

## Provider Session, Stream, Steer, And Stop

Manual agent creation uses `config.provider: "keiyaku/mirror"` with
`config.options: { world, akuId }`. At creation, the plugin persists a known
model into `config.model` (removing the `mirror` placeholder when unavailable
without blocking creation). Paseo shows the Keiyaku provider with its
theme-adaptive seal icon. Its availability probe locates the installed SDK
via `keiyaku` on `PATH` and checks compatibility without launching the CLI or
reading a World. Successful loads are reused; failed checks retry on demand.

- **Pull-backed stream**: each open session holds one serial pull-backed
  `Akuma.stream` observation for its full lifetime (no polling timers). Signals,
  explicit refresh, Tell, and proven Stop coalesce onto that observation. Failed
  or ended streams retain prior display, surface an unavailable notice, and
  reopen only on the next explicit refresh.
- **Timeline mapping**: reports and surveillance changes are informational
  notifications. Approval waits are warnings; clearance is informational.
  Thoughts appear as reasoning. The mirror suppresses a final answer that
  repeats trailing speech after the last tool in the same Turn, and publishes a
  matching clipped answer's continuation under the speech's existing identity.
  Distinct answers and the underlying SDK history stay intact. Canceled outcomes
  close the Turn without an error item.
- **Tool details**: native tool items use Turn-scoped tool identities. The
  mirror passes through witnessed MCP server and tool identities to Paseo. A
  successful whole-image read adds an inline preview, resolving relative paths
  against the Akuma's execution directory when known (SVG only for `imageView`).
  Observed file patches become single- or multi-file edit diffs; observed text
  writes become write previews. Single-file edits forward witnessed before
  and after text; patchless single-file changes remain edit or write cards,
  including on completion. Generic tool items expose structured input and
  observed output directly, with the full call and result in metadata. Web
  fetches appear as fetch cards. Search scope selects grep, glob, or web
  search. Unwitnessed results end only the associated tool item as canceled.
- **Steer & prompt**: message text, text attachments, review comments,
  forge/GitHub references, and uploaded-file metadata are passed in order as
  one Tell. The `prompt.image` capability forwards PNG, JPEG, GIF, and WebP
  attachments in order to the image-capable Keiyaku SDK, with or without text.
  Uploaded file contents are never read, and image bytes do not enter the
  mirror timeline. Commands, other image types, and output schemas are refused.
  Ordinary Steer calls SDK `tell` without interrupting (holding racing
  history publication until correlated via `clientMessageId` and admitted
  `tellId`). Auto prompts correlate only their own Tell's latest delivery and
  open Turn; pending or ended Tells still
  acknowledge admission without claiming a live Turn. Ordinary SDK requests
  time out at 30s; idle stream frames stay unbounded.
- **Stop**: calls SDK `kill` through the same bounded transport, coalescing
  overlapping Stops and preserving session identity and history for later Tell.

## Verification

Focused tests exercise mocked transports, fake and real built SDK packages,
and the installed Paseo bundle evaluator without restarting the user's Paseo
daemon. Any live experiment must use a temporary `PASEO_HOME` and unused TCP
port.
