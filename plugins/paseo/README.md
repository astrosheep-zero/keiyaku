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

- **Composer capsule & mobile popover (`addComposerPillItem`)**: polls
  structured Kanshi counts for the active workspace and opens a compact
  filterable Kanshi board popover (`All` / `Contracts` / `Akuma` / `Debts`) on
  narrow viewports or when the panel is closed.
- **Live Kanshi workspace panel (`useWorkspaceLayout`)**: renders the full
  World board from the same structured `readKanshiBoard` RPC, keeping full
  titles, delivery and gate checklists, non-zero diff stats, live/faulted
  attached Akumas, direct prerequisites, copyable identities, and explicit
  section diagnostics.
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

Attachment and recovery share one activation-owned in-memory directory index
covering archived and background entries (four-second local deadline, max
ancestry depth 32; forwarder RPC hops bounded to 1.5s):

- **Akuma parents** match persisted canonical World and AkuId; missing Akuma
  parents are repaired recursively from frozen birth callers.
- **External parents** match `persistence.metadata.provider` (or
  `persistence.provider`) plus native session ID (`persistence.sessionId` for
  Codex/Pi/Claude; `persistence.metadata.pluginProviderPersistence.data`
  `sessionId`/`conversationId` for Antigravity, never opaque resume handles or
  generic `paseo` attribution).
- **Registration handoff & recovery**: before a `keiyaku` provider session
  opens, a one-shot directory subscription awaits host registration and
  reannounces only a still-open Turn. On refresh without a local session,
  `akuma.turn-started` may unarchive and `agent.reload()` a unique archived
  mirror to resume live observation; terminal outcome and body-end refreshes
  skip archived mirrors. `session.can_stop_runtime` answers false for open
  mirrors; host close/archive releases observation only and never kills the
  Akuma.

## Mirror Titles & Backfill

Creation uses daemon idempotency on canonical World/AkuId with a bare AkuId
title; attachment and ordinary refresh attempt bounded title updates using
`Akumas.of(world).aliases({ akumaIds })` (`@reviewer (aku/elite/1234abcd)` or
bare full ID when unaliased). An explicit one-shot backfill script updates
existing mirrors over the daemon's local owner socket (30s bound, rename-only):

```sh
node plugins/paseo/forwarder/backfill-titles.mjs /Users/astrosheep/Developer/keiyaku-v4 [aku/elite/abcd]
```

## Provider Session, Stream, Steer, And Stop

Manual agent creation uses `config.provider: "keiyaku/mirror"` with
`config.options: { world, akuId }`. At creation, the plugin persists a known
model into `config.model` (removing the `mirror` placeholder when unavailable
without blocking creation) and locates the installed Keiyaku SDK once via
`keiyaku` on `PATH` (or `KEIYAKU_PUBLIC_PACKAGE` in tests).

- **Pull-backed stream**: each open session holds one serial pull-backed
  `Akuma.stream` observation for its full lifetime (no polling timers). Signals,
  explicit refresh, Tell, and proven Stop coalesce onto that observation. Failed
  or ended streams retain prior display, surface an unavailable notice, and
  reopen only on the next explicit refresh.
- **Timeline mapping**: reports and surveillance changes map to informational
  notifications; thoughts to reasoning; speech to assistant messages (reusing
  producer `foldedSaidSequence` so answered outcomes do not duplicate final
  narration); tools to native `tool_call` items keyed by Turn-scoped `toolId`
  (single-file `fileChange` with observed `patch` renders as native edit diff;
  unwitnessed results end only that tool item as canceled); canceled outcomes
  close the Turn without an error item.
- **Steer & prompt**: nonblank plain text only; ordinary Steer calls SDK `tell`
  without interrupting (holding racing history publication until correlated via
  `clientMessageId` and admitted `tellId`). Auto prompts correlate only their
  own Tell's latest delivery and open Turn; pending or ended Tells still
  acknowledge admission without claiming a live Turn. Ordinary SDK requests
  time out at 30s; idle stream frames stay unbounded.
- **Stop**: calls SDK `kill` through the same bounded transport, coalescing
  overlapping Stops and preserving session identity and history for later Tell.

## Verification

Focused tests exercise mocked transports, fake and real built SDK packages,
and the installed Paseo bundle evaluator without restarting the user's Paseo
daemon. Any live experiment must use a temporary `PASEO_HOME` and unused TCP
port.
