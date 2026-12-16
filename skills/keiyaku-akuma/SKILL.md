---
name: keiyaku-akuma
description: >-
  Use when the work involves `Akuma` or `Aku`, or when you want other hands on
  it: delegating a job, or fanning out research, checks, or other parallel
  work.
---

# Keiyaku Akuma

Use `Akumas` to delegate implementation, review, verification, or parallel research.

## 1. Aliases And Operations (`spawn`, `tell`, `wait`)

- **Alias every worker at birth:** assign a role or lane alias when spawning (`@deliverer`, `@reviewer`,
  `@scout`) so `status`, `wait`, `tell`, and `history` read by role across lanes. Spawning an `akumaName` always
  births a new instance — address the existing `@alias` or `AkuId` with `tell` to continue that worker; keep the
  bare `aku/<name>/<id>` only when reassigning the `@alias` to a replacement.
- **`spawn` and `tell` do not wait:** `spawn` observes birth and submission of its optional first input; ordinary
  `tell` confirms admission only. Supervise with a separate `wait <aku/...|@alias|kei/...>... --duration <duration>`: it
  wakes on any settlement unless `--all` requires every member, accepts mixed selectors, and a deadline never
  kills workers. Pass `--duration 0ms` for a non-blocking snapshot across multiple selectors (since `status` takes one).
- **One input's text answer:** `tell --wait [<duration>]` bounds that exact input's observation; worker-wide
  completion is a separate `wait`, which for a `kei/...` member means the next journal change or terminal state.
- **Interrupting `tell`:** `tell` queues steering without blocking; interrupt only when the worker is on the wrong
  track and must yield its current attempt.

## 2. Commissioning Context

- **A `kei/...` association records a `Dispatch` only:** it neither sets the working directory nor injects terms.
  Point the working directory at the appointed worktree and put the `Contract` ID, worktree path, current `Arc`,
  and expected return in the prompt.
- **`report` on long tasks:** a worker records mid-turn progress without stopping and immediately wakes any waiting
  caller (including `wait --all`) with `report/<n>`; ask workers to report milestones or blockers rather than polling,
  and read full text in `history`.
- **Runtime instructions (`--bare`):** pass `--bare` on `spawn`/`fork` to omit Keiyaku's runtime instruction section
  (required for generic ACP providers).

## 3. Observing, Branching, And Automation

- **`kanshi`, `status`, `history`, `surveil`:** `kanshi` shows the `World` board; `status <aku/...|kei/...|@alias>`
  observes one identity (plural selectors are refused); `history` pages bounded entries, `--id` expands a printed row
  or one `turn/N`/`report/N`, and `--answer` returns the latest retained answered Turn; `surveil` / `unsurveil`
  subscribes or withdraws your host owner from completion and report notifications for any born `Akuma` in the World,
  not only children you spawned.
- **`ls`, `fork`, `kill`:** `ls` lists akumaNames (`aku/`), instances with life and associations (`aku/*/*` or
  `aku/<name>/*`, with `--mine` for your call tree) or `kei/`; `fork --at turn/N` branches a new `Akuma` from a
  retained answered turn found in `history` (requires a provider fork point); `kill` stops work or closes lost local
  execution while keeping history.
- **JavaScript orchestration:** read [Automation With The `Akuma` API](references/automation.md) for tournaments,
  adversarial checks, or custom concurrency.
