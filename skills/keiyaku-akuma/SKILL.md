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

- **Alias each Akuma at birth:** use a role or lane alias (`@deliverer`, `@reviewer`, `@scout`) with
  `status`, `wait`, `tell`, and `history`. Spawning an `akumaName` always creates a new Akuma. Continue
  with `tell`; keep the bare `aku/<name>/<id>` when reassigning the alias to a replacement.
- **`spawn` and `tell` do not wait:** `spawn` observes birth and submission of its optional first input; ordinary
  `tell` confirms admission only. Supervise with a separate `wait <aku/...|@alias|kei/...>... --duration <duration>`: it
  wakes on any settlement unless `--all` requires every member, accepts mixed selectors, and a deadline never
  kills Akumas. Pass `--duration 0ms` for a non-blocking snapshot across multiple selectors (since `status` takes one).
- **One input's text answer:** `tell --wait [<duration>]` bounds that exact input's observation; to observe the Akuma
  as a whole, use a separate `wait`, which for a `kei/...` member means the next journal change or terminal state.
- **Interrupting `tell`:** ordinary `tell` steers without interrupting the Akuma. `--interrupt` preempts the
  current attempt and may abort commands already running.

## 2. Commissioning Context

Put durable read-only background (docs, reference files, commits, repros, specs) in the Contract's `## Context`, not only in a `spawn` prompt, so both Deliverer and Reviewer read it.

- **A `kei/...` association defaults `workdir` to that Contract's appointed worktree** (pass `--workdir`
  explicitly to override, e.g. repo root for a shared reviewer). It does not paste the Contract into your
  prompt, so still state the `Contract` ID, objective, and expected return in the prompt.
- **Related work:** state the shared goal and introduce the peers to each other. A Keiyaku alias does
  not join a Square. Give each peer a name to join under and a reason to contact the other. For example:

  > Join `/repo/.square/gum.square` as @denji. The Chewing Gum Devil can glue people in place.
  > Check with @power about which exits are still clear before choosing a route.

  > Join `/repo/.square/gum.square` as @power. You're getting civilians out. Tell @denji
  > directly if an exit is blocked so he can change routes.

- **`report` on long tasks:** an Akuma can record mid-turn progress without stopping and wake any waiting
  caller (including `wait --all`) with `report/<n>`; read full text in `history`.

### Context inheritance

- **`spawn` — Fresh context.** A new Akuma starts without the prior conversation. Supply the relevant assignment and evidence explicitly.
- **`tell` — Continue existing context.** Keep the same Akuma, prior assumptions, and context consumption.
- **`fork` — Branch existing context.** Start an independent Akuma from a retained answered Turn, sharing the investigation up to that point without sharing subsequent work. Requires provider support.

An investigator can continue into implementation via `tell`, branch into competing implementations via `fork`, or hand settled findings to a fresh implementer via `spawn`.

## 3. Observing, Branching, And Automation

- **`kanshi`, `status`, `history`:** `kanshi` shows the `World` board; `status <aku/...|kei/...|@alias>`
  observes one identity (plural selectors are refused); `history` pages bounded entries, `--id` expands a printed row
  or one `turn/N`/`report/N`, and `--answer` returns the latest retained answered Turn.
- **Notifications:** `spawn`, `fork`, `tell` and `surveil` subscribe you across turns. Check `status` or `kanshi`;
  `unsurveil` stops notifications until you `tell` or `surveil` again.
- **`ls`:** use `ls names` to find spawnable names. `ls aku` or `ls aku/<name>` lists instances with life and
  associations, running first and then by recency. Use `--active`, `--settled`, or `--all` to select lifecycles;
  add `--mine` to an explicit instance selector to narrow to your call tree.
- **`fork`, `kill`:** `fork [--at turn/N] [--alias @name] [<prompt> | -]` branches a new `Akuma` from an answered
  turn (default: latest retained answered turn; requires a provider fork point). `kill` stops work or closes lost
  local execution while keeping history.
- **JavaScript orchestration:** read [Automation With The `Akuma` API](references/automation.md) for tournaments,
  adversarial checks, or custom concurrency.
