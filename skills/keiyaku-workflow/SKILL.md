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
  `review`; the holder may review an Akuma's delivery directly.

## 2. Lifecycle And Evidence

- **Work & Preview:** commit small deliveries in the appointed worktree; advance large or multi-stage work through
  child `kei`s (`--target kei/<parent>`). Pass `--include-dirty` on `verify`/`deliver` to capture non-ignored edits
  without moving `HEAD` or the real index. Use `deliver --dry-run` to inspect the candidate, conflicts, and evidence.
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

Each appointed worktree already contains read-only `.keiyaku/KEIYAKU.md` (admitted terms) plus
seat skills (`keiyaku-onboarding`, `keiyaku-deliver`, `keiyaku-review`), so Akumas spawned inside the worktree do
not need the full `Contract` pasted into their prompt; a shared `@reviewer` at the repo root cannot see worktree
seat skills and reads terms via `show` or the worktree path.

Assign a role `@alias` when spawning an `Akuma` (`keiyaku-akuma`); passing `--contract <kei/...>` defaults
its working directory to the appointed worktree (pass `--workdir` explicitly for a shared `@reviewer` at the
repo root), and state the `Contract` ID, objective, and expected return in the prompt:

- **`@holder-<name>`:** the `kei` ID and scope, appointed worktree, and holder loop; the return is the
  terminal `accepted` or `abandoned` receipt.
- **`@deliverer`:** `Contract` ID, objective, appointed worktree, and whether to run `verify` and `deliver`.
  For related work, include the peer's name, what to check together, and where to reach them directly.
  With Square, give the shared absolute path and the names to join under (see `keiyaku-babysit`).
  If the connection emerges later, introduce both sides via `tell`. Return `verify` and `deliver` receipts.
- **`@reviewer`:** `Contract` ID, appointed worktree, and instruction to inspect and record `review`; the return is
  a `review` receipt. Reuse the same `@reviewer` via `tell` across rework rounds; if shared across `kei`s, spawn it
  at the repo root (not a worktree that will retire) and pass each `kei` ID and worktree path per turn.

Then:

- **Unmet gates or review findings:** steer `@deliverer` with `tell`, observe its settlement with
  `wait @deliverer --duration <duration>`. When `@deliverer` and `@reviewer` disagree on code facts or a
  `Contract` term, put them in a shared `.square/<topic>.square` to work it out directly
  instead of relaying messages between them.
- **As soon as related implementations take shape**, trace one case through them together, even across
  different files. If one side reconstructs a fact the other discarded, or both decide the same rule,
  find out why. Agree on who owns the fact and what can be removed before more code depends on it.
- **Revisit your own terms (`Intent` > other written terms).** When code reality or Deliverer `report` evidence
  challenges `Design`, `Region`, `Verification`, or `target`/`after` (or exposes a flawed premise in `Intent`),
  never pressure the Deliverer into blind compliance. Use `tell` for changes within the terms; where written
  terms or topology must change, `amend` immediately. Give a nonblank `--reason <text>` and request at least
  one change: `oldText`/`newText` document edits, `target`, `after`, or `gates`. Amend the parent's terms if
  needed. If `Intent` itself changes fundamentally, `abandon` (optionally with `--reason <text>`) and
  `bind` a new `kei`, or explicitly `amend` `## Intent`.
- **For a combined delivery**, treat every child as a real gate: give it a narrow `Region`, run explicit
  `verify`, and review its full diff for shortcuts and redundancy before landing. Bind dependent Stage N+1
  only after Stage N lands; if a landed child or `report` changes the plan, `amend` the parent first.
  Keep the parent active and hold off on its delivery until intended children land: nothing waits automatically.
  Landing changes the worktree, not the parent's terms, candidate, or testimony. Inspect the full diff from
  the parent's start and simplify across accepted parts in its worktree. Run the parent's own `verify` and
  full-change `review`; child receipts cannot substitute. Give the reviewer the shared case and both code paths.
