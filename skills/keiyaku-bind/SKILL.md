---
name: keiyaku-bind
description: >-
  Must read before binding a `kei` (`Contract`), which defines one bounded
  delivery — what to build, how it works, and how it will be judged. Teaches
  how to write its terms.
---

# Before Binding A Keiyaku

`bind` records a `Contract` whose objective, design, and acceptance boundary are
closed. Never `bind` a wish list ("support X", "clean up Y") that leaves the
mechanism for the `Deliverer` to invent: if the design is still open, inspect the
codebase yourself or send an `Akuma` to settle the approach first (or record a
`Debt` if deferring the work). Associating an open `Debt` at `bind` holds it;
acceptance settles it `done`.

## 1. Boundaries, Seams, `Arcs`, And Parallelism

- **One independently acceptable outcome per `kei`:** if part of the work can
  be reviewed and accepted while another part remains unfinished, `bind` them as
  separate `kei`s. Shared themes, workers, verification commands, or
  overlapping `Regions` do not justify combining outcomes.
- **Lock down seams when splitting `kei`s:** write the exact seam into each
  `kei`'s `## Design` — who owns the boundary, the shared types and signatures,
  and the invariants both sides rely on. A loose seam makes both sides validate,
  transform, or track the same state twice, or tempts an extra adapter or shim
  to paper over a mismatch. If the seam cannot be fixed up front, keep both
  sides in one `kei` (advanced with `Arcs`) or `bind` a prerequisite `kei` that
  establishes the shared boundary first (`after`).
- **Divide complex `kei`s into `Arcs`:** when one indivisible outcome is still
  large or multi-stage, break its execution into **`Arcs`** (`arc`) so each
  commission tackles one focused chapter (`This Arc: ...`) rather than a
  monolith.
- **Parallel lanes, targets, stacking, and `after`:** run independent `kei`s in parallel.
  Inspect active write surfaces with `region` for planning, and declare `after`
  only for true logical prerequisites (ready dependents auto-land when prerequisites
  accept). Omitting the target selects the current branch, or no target on a
  detached HEAD; `--no-target` (`target: null`) binds without a landing target.
  Targeting another active `kei/...` stacks onto its appointed worktree (starting
  from its committed `HEAD` and landing there instead of the main branch). Use
  `bind --fork-of <kei/...>` to copy an existing `Contract`'s terms and target
  as a fresh starting point.

## 2. Authoring The `Contract` Document

~~~~markdown
# <Delivery title>

## Context
<Motivation, authority, baseline, and out-of-scope boundaries.>

## Objective
<One observable, independently acceptable outcome.>

## Design
<Concrete mechanism, seam contracts, data/control flow, invariants, and failure handling.>

## Region
<Narrowest repository-relative write paths/globs this approach actually edits; trailing / means /**.>

## Criteria
<Observable pass and refusal conditions.>

## Verification
```bash timeout=5m
<optional runnable checks; each fence runs in its own clean scratch>
```
~~~~

- **Depth bar:** `## Design` settles the concrete mechanism, seam contracts,
  data/control flow, invariants, and failure handling clearly enough that two
  independent `Deliverers` would not invent incompatible designs.
- **Structure scales with the change:** a small change needs one tight paragraph
  naming the exact files and functions, their inputs and outputs, and the edge
  cases. A cross-module, stateful, or algorithmic change adds only the
  subsections that carry real decisions (interfaces and seams, data and
  persistence, approach and flow, pseudocode) and omits the rest. Headings
  answer the change; they are not a form to fill.
- **Narrowest `Region`:** list only the repository-relative paths or globs this
  approach actually writes, not files it merely reads and not broad parent
  directories. One pattern per line; a trailing `/` means `/**`.
- **Gates and `verified`:** omitting gates uses `gates.default` if configured,
  otherwise `reviewed`. Explicit `verify` runs valid `## Verification`
  declarations regardless of gate selection. With `verified`, it records evidence
  and may complete placement; without it, it returns results without testimony,
  journal facts, or placement effects. Executable checks in `## Verification`
  use closed `bash`, `zsh`, or `pwsh` fences (with optional surrounding notes;
  without `verified`, the section may be reference-only or omitted).
- **Independent scratch and worktree hooks:** each fence starts clean. Put
  shared setup in a replay-safe script. Commit it with `worktree.create` in
  `.keiyaku/settings.json` for managed worktrees and each scratch (use
  `worktree.destroy` to clean up external resources on retirement, and
  `reconcile --retry-hooks` to rerun setup hooks on an existing worktree). For
  npm, restore a private copy keyed by lockfile, Node version and platform, or
  run `npm ci` on a miss.

  ```json
  { "worktree": { "create": [
    { "name": "deps", "argv": ["node", "scripts/provision-worktree-dependencies.js"], "timeoutMs": 300000 }
  ] } }
  ```

## 3. After Binding

Every `kei` has **one and only one holder** accountable for driving it to a
terminal outcome: you by default, unless you explicitly hand the entire holder
loop to one dedicated `Akuma`. Work and commit inside the appointed worktree path
from the receipt (run `reconcile` if appointment lagged), advance multi-stage
work with `arc`, and continue with `keiyaku-workflow`.
