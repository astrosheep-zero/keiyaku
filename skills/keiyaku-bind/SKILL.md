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
- **Parallel lanes, targets, and `after`:** run independent `kei`s in parallel.
  Inspect active write surfaces with `region` for planning, and declare `after`
  only for true logical prerequisites. Omitting the target selects the current
  branch, or no target on a detached HEAD; `--no-target` (`target: null`) binds
  without a landing target; targeting another active `kei` stacks on its
  appointed worktree.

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
- **Independent scratch:** each executable fence starts in a clean worktree.
  Include any required build in that fence or its setup hook. Earlier fences
  cannot prepare later ones.

### Sharing setup across checks

Before adding an install step to every fence, check `worktree.create` in the
project's `.keiyaku/settings.json`. It runs when a managed worktree is created
and before **each** verification fence in its own scratch. Verification reads
the settings from the prospective integration, so commit the settings and any
setup script the hook calls.

For example, an npm project with a provisioning script can use this entry:

```json
{
  "worktree": {
    "create": [
      {
        "name": "provision-dependencies",
        "argv": ["node", "scripts/provision-worktree-dependencies.js"],
        "timeoutMs": 300000
      }
    ]
  }
}
```

Supply the script in your project. Commands run in order from the new
worktree's root. Give each a unique name and make the whole phase safe to
repeat. Once the hook provides dependencies, keep just the build and check
in the fence.

Moving `npm ci` into the hook still installs once per scratch. To skip repeat
installs, have the script restore a private copy from an immutable cache
keyed by the lockfile, runtime, platform and install options. On a miss,
run the project's locked install. Keep writable dependencies isolated
between worktrees.

## 3. After Binding

Every `kei` has **one and only one holder** accountable for driving it to a
terminal outcome: you by default, unless you explicitly hand the entire holder
loop to one dedicated `Akuma`. Work and commit inside the appointed worktree path
from the receipt (run `reconcile` if appointment lagged), advance multi-stage
work with `arc`, and continue with `keiyaku-workflow`.
