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

## 1. Planning The Work

**What should the combined change look like?**

Design it as if you were implementing it alone. Before splitting the work,
trace one real case across the proposed boundary. Which code already owns the
facts, applies the rules, and transforms the data? Decide what to reuse,
replace, or remove. Two views of the same decision can present it differently
without each making the decision.

**What can be accepted independently?**

- Separate `kei`s for independently acceptable outcomes. Each has its own
  delivery, integration, and gate lifecycle. Shared workers, verification
  commands, or overlapping `Regions` do not justify combining outcomes.
- Use `Arcs` for chapters of one indivisible outcome. Each chapter can be
  commissioned separately without creating another acceptance boundary.

**What must be agreed before work can proceed in parallel?**

- Run independent work in parallel. Use `region --shared` to see where active
  Contracts plan to write in common, or `region --path <pattern>` to check a
  proposed write.
- In each affected `## Design`, name who owns each shared rule or state,
  what the other side consumes, and the shared types, signatures, and
  invariants. If the seam cannot be fixed up front, keep both sides in one
  `kei` or establish it in a prerequisite `kei`.

**Where should the changes land, and in what order?**

- **Landing order - `after`.** Work can start now; placement waits for the
  prerequisite to be accepted. Ready dependents land automatically. This
  orders placement without supplying code.
- **Shared starting point - `--target kei/...`.** If B needs A's unlanded
  code, target A. B starts from the committed `HEAD` of A's appointed
  worktree and lands back into it. A must stay active. Targeting does not
  imply `after`.
- **Combined delivery - same target, different reason.** For example, a
  board and a receipt can each be accepted separately, yet still need to
  agree on how they present the same failed check. Both can target one
  active Contract for that combined outcome and work in parallel. After
  both land, its holder can run the case through both views, fix the
  combined change, and put it through that Contract's own delivery and
  gates. A child landing changes the destination worktree, not the
  destination's terms, candidate, testimony, or acceptance. Nothing keeps
  the destination open for its children automatically.

**Other binding options**

Omitting the target selects the current branch, or no target on a detached HEAD.
`--no-target` binds without a landing target. `bind --fork-of <kei/...>` copies
an existing Contract's terms and target as a fresh starting point.

## 2. Authoring The `Contract` Document

~~~~markdown
# <Delivery title>

## Context
<Motivation, authority, baseline, and out-of-scope boundaries.>

## Objective
<One observable, independently acceptable outcome.>

## Design
<Concrete mechanism, seam contracts, data/control flow, invariants, and failure handling.
For a constraint that limits the design, name its source and what would break
without it. Distinguish the required outcome from the chosen approach.>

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
- **Explain consequential constraints:** name the caller, promise, or failure
  that justifies the restriction. Instead of "keep the receipt unchanged,"
  say which fields a client reads and what can change. If the aim is only to
  avoid unrelated edits, say so in the commission. Leave private choices open
  unless the outcome depends on them. A rationale explains a binding term;
  it does not authorize a worker to waive it.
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

**Verification granularity.** Each fence runs in its own clean scratch, with
independent evidence and setup costs. Separate checks can be rerun individually
(`verify --index`); checks in one fence share setup and intermediate artifacts
but pass or fail together.

**Worktree hooks.** Put shared setup in a replay-safe script. Commit it with
`worktree.create` in `.keiyaku/settings.json` for managed worktrees and each
scratch. For npm, restore a private copy keyed by lockfile, Node version and
platform, or run `npm ci` on a miss.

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
