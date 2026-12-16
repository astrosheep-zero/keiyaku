---
name: keiyaku-babysit
description: >-
  Entering babysit mode: supervising parallel work across multiple `Akuma` and
  `Contracts` as they advance, instead of doing the work yourself.
---

# Keiyaku Babysit

Babysitting drives a fleet of parallel `Contracts` and `Akumas` to completion without doing the implementation
work yourself.

## 1. Lane Grains And Reviewer Staffing

- **You hold the `kei` (`@deliverer-x`):** dispatch `Deliverer` per chapter, pick a review pattern below, and
  advance `verify`, `deliver`, and `review` as workers return.
- **Delegated holder (`@holder-x`):** one dedicated `Akuma` holds the whole fulfillment loop. Watch the
  `Contract`'s journaled state (`status <kei/...>`, `wait kei/... --duration <duration>`) and steer **through**
  `@holder-x` with `tell`; never micromanage its workers behind its back.
- **Direct holder review:** lowest latency and zero cold start for small, clear diffs; avoid on large diffs or
  busy fleets where reading diffs crowds out supervision and shares design blind spots.
- **Shared cross-`kei` `@reviewer`:** steer one standing reviewer via `tell` across related small-to-medium
  `kei`s to skip cold starts and catch cross-`kei` drift. Spawn it at the repo root (never inside a worktree that
  will retire), pass each `kei` ID and worktree path per turn, and rotate it when context bloats or lanes queue.
- **Per-`kei` `@reviewer-x`:** use for large, high-risk, or heavily parallel independent `kei`s that need fresh
  eyes without queuing; reuse that `@reviewer-x` via `tell` across rework rounds rather than spawning a fresh one
  per delivery.

## 2. The Event-Driven Supervision Loop

1. **Scan the board (`kanshi`):** which `kei`s are ready to land, which wait on `after` prerequisites or gates,
   and which `@alias`es run (`●`), succeeded (`✓`), or failed (`!`). `ls "aku/*/*"` lists recent instances,
   `ls kei/` active Contracts, and `status <kei/...|aku/...|@alias>` one identity.
2. **Wait on the fleet (`wait`):** pass in-flight `@alias`es and `kei/...` IDs with `--duration <duration>`; it wakes on
   *any* settlement unless `--all` requires every member, and a deadline never kills work.
3. **Act on the waking lane immediately:** read its receipt or `history`, steer with `tell`, or launch the next
   stage (such as `@reviewer` after `@deliverer` tenders), then `wait` again for the remaining lanes.

## 3. Parallel Landing And Lane Recovery

- **A sibling `kei` landing on the same target branch:** do **not** make other lanes' `Deliverers` rebase,
  re-`deliver`, or re-`verify` preemptively. Keiyaku re-integrates clean target movement and ready `after`
  dependents, and both `review` and default (`optimistic`) `verify` evidence stay valid while the diff is
  unchanged. Act only on the receipt:
  - `⧗ awaiting verification ...` (`strict` mode, unverified checks, or changed diff): run a fresh `verify` directly.
  - Merge conflict: the `Deliverer` runs `deliver --materialize-conflict --include-dirty` in the appointed worktree,
    resolves the conflict, and re-`deliver`s with `--include-dirty`.
- **Silent or wedged worker:** on an empty answer with a clean worktree, or a stall without progress, check
  `history <aku>`, send one steering `tell`, or `kill` it and spawn a replacement under the same `@alias`.
- **Unrecorded review verdict:** if `@reviewer` left its analysis in `history` without recording `review`, read
  `history` and record the verdict yourself (unless you were the `Deliverer`), or `tell` `@reviewer` to record it.
