---
name: keiyaku-workflow
description: >-
  Read when driving a bound `kei` (`Contract`) from worktree delivery through
  `verify` and `review` to target movement, `amend`, or `abandon`.
---

# Keiyaku Workflow

The holder drives one `Contract` from binding to `accepted` or `abandoned`.

## 1. Roles

A `kei` has three roles; one agent may fill several, except the `Reviewer` must not be the `Deliverer` of the
candidate under review.

- **`Holder` (one and only one per `kei`):** owns the fulfillment loop and acceptance until terminal. You are the
  holder unless you hand the entire loop for that `kei` to one dedicated `Akuma`; delegating `Deliverer` or
  `Reviewer` tasks never transfers or splits holder ownership.
- **`Deliverer`:** builds the change in the appointed worktree and tenders it with `deliver`.
- **`Reviewer`:** judges the candidate against the `Contract` terms and records `satisfied` or `unsatisfied` with
  `review`; the holder may review a worker's delivery directly.

## 2. Lifecycle And Evidence

- **Work & Preview:** commit in the appointed worktree (use `arc` to advance complex `kei`s chapter by chapter),
  or pass `--include-dirty` on `verify`/`deliver` to capture non-ignored edits without moving `HEAD` or the real
  index. Use `deliver --dry-run` to inspect the candidate, conflicts, and evidence without mutating state.
- **`verify`:** runs `## Verification` fences in independent clean scratch against the prospective integration
  regardless of gate selection. Use `--index <n>` to run one declaration by its 1-based position; each check tracks
  its own evidence. With `verified`, it records evidence and may complete placement; without it, results carry no testimony,
  journal facts, or placement effects.
- **`deliver` & `review`:** `deliver` tenders the worktree candidate and `review` records verdict testimony before
  or after it; neither runs `Verification`.
- **Automatic placement:** whichever of `deliver`, satisfied `review`, or post-delivery `verify` satisfies the last
  gate and `after` prerequisite lands the candidate, retiring the worktree, settling bound `Debts`, and cascading
  ready `after` dependents.
- **Target movement:** by default, Keiyaku handles clean merges against the latest target at placement.
  `review` and default (`optimistic`) `verify` evidence stay valid while the diff is unchanged.
  - Merge conflict: run `deliver --materialize-conflict --include-dirty` in the appointed worktree to preserve
    edits and project the conflict, resolve it, then `deliver --include-dirty`.
  - `⧗ awaiting verification ...` (`strict` mode, unverified checks, or changed diff): run a fresh `verify` directly.

## 3. Commissioning And Next Moves

Each appointed worktree already contains read-only `.keiyaku/KEIYAKU.md` (admitted terms and current `Arc`) plus
seat skills (`keiyaku-onboarding`, `keiyaku-deliver`, `keiyaku-review`), so workers spawned inside the worktree do
not need the full `Contract` pasted into their prompt; a shared `@reviewer` at the repo root cannot see worktree
seat skills and reads terms via `show` or the worktree path.

Assign a role `@alias` when spawning an `Akuma` (`keiyaku-akuma`), pass the appointed worktree as its working
directory, and state the `Contract` ID, worktree path, and current `Arc` in the prompt:

- **`@holder-<name>`:** the full `kei`, current `Arc`, appointed worktree, and holder loop; the return is the
  terminal `accepted` or `abandoned` receipt.
- **`@deliverer`:** objective/current `Arc`, appointed worktree, and whether to run `verify` and `deliver`; the
  return is `verify` and `deliver` receipts.
- **`@reviewer`:** `Contract` ID, appointed worktree, and instruction to inspect and record `review`; the return is
  a `review` receipt. Reuse the same `@reviewer` via `tell` across rework rounds; if shared across `kei`s, spawn it
  at the repo root (not a worktree that will retire) and pass each `kei` ID and worktree path per turn.

Then:

- **Unmet gates or review findings:** steer `@deliverer` with `tell`, observe its settlement with
  `wait @deliverer --duration <duration>`, or open the next `arc`.
- **When parallel changes meet:** inspect both implementations together, even if Git merges them cleanly.
  Trace the same case through both. If two lanes decide the same thing, or one discards information the
  other reconstructs, check whether a real external constraint requires it. Revisit the terms you wrote
  before asking a worker to patch around them. When a worker challenges a clear term, check what it
  protects and who depends on it. Explain why it must stand or revise it before the affected work lands.
- **Resolve the mismatch:** decide which side owns the rule and what the other can delete. Coordinate
  through each affected holder. Use `tell` for work within the terms; have the holder `amend` any active
  terms that must change within the same objective and acceptance boundary. Give the reviewer both code
  locations and the case that exposed the mismatch.
- **Objective or acceptance boundary changes:** `abandon` and `bind` a new `kei`.
