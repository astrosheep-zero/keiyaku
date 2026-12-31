---
name: keiyaku-babysit
description: >-
  Use when planning or managing parallel work across multiple
  Akumas or Contracts.
---

# Keiyaku Babysit

## 1. Decide Who Drives Each Lane Before Dispatch

- **Pace child pipelines:** run disjoint children in parallel; hold dependent Stage N+1 until Stage N lands
  into the parent. Scan `kanshi` for landed children unblocking the next stage or parent integration.
- **Delegate implementation** to `@deliverer-x` when you can drive review, rework, and acceptance yourself.
- **Delegate the whole `kei`** to `@holder-x` when deliveries would queue behind your other work. Watch the
  `Contract` and steer through `@holder-x` with `tell`. You can keep some lanes and delegate others.
- **Delegate fleet coordination** when even routine handoffs compete for your attention. Give one `Akuma`
  the active lanes, their holders, pending decisions, and what to escalate. Tell holders who now coordinates
  them and confirm the handoff. Each `kei` still has one holder.
- **Connect related lanes.** Who produces a fact another lane consumes? Whose decisions can
  invalidate another's assumptions, even across disjoint files? Introduce those peers before
  dispatch or as soon as the dependency emerges. Leave unrelated lanes out.
  When Square is available, use the `square` skill to find a shared square or build one if none
  fits. Give both sides the same absolute path, their Square names, and a concrete question
  to settle directly rather than relaying every exchange through the lead.

## 2. Match Capacity to the Bottleneck

- **Direct holder review:** review an Akuma's small, clear diff yourself to skip startup and handoff costs.
  Large diffs can crowd out supervision; an independent reviewer can catch shared design blind spots.
- **Shared `@reviewer`:** reuse one reviewer at the repo root across related `kei`s to catch cross-lane drift.
  Pass each `kei` ID and worktree path via `tell`. Rotate when context bloats; add reviewers when lanes queue.
- **Per-`kei` `@reviewer-x`:** use for large, high-risk, or independent parallel changes that need fresh eyes.
  Reuse the same reviewer across rework rounds.
- **Expensive checks:** if the machine can run only two heavy `verify` jobs at once, queue just those jobs.
  Keep independent implementation and review moving. For a shared queue, give one coordinator the ready
  candidates and have Akumas report starts and finishes. A `wait` timeout does not free a slot.

## 3. Catch Missed Handoffs

1. **Scan `kanshi` before waiting.** Look for ready work with nobody advancing it: a delivered candidate
   awaiting review, a candidate ready for `verify` but missing from the queue, or a reviewer who returned analysis
   without recording a verdict. Check `status` or `history` and route the handoff to its owner.
2. **Wait across lanes.** Include active Akuma aliases and delegated `kei/...` IDs in one `wait`.
   Act on the waking lane immediately, then wait on the remaining work. When doing your own work,
   use notifications and rescan the board when you return.
3. **Silent or wedged Akuma:** check `history <aku>` for progress before intervening. Steer with `tell`, or
   `kill` and spawn a replacement under the same `@alias`.
