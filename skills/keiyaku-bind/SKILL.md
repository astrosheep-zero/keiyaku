---
name: keiyaku-bind
description: >-
  Must read before binding a `kei` (`Contract`), which defines one bounded
  delivery — what to build, how it works, and how it will be judged. Teaches
  how to write its terms.
---

# Before Binding A Keiyaku

`bind` records a `Contract` whose intent and design approach are settled. Never `bind` a
wish list ("support X", "clean up Y") that leaves the mechanism for the `Deliverer` to
invent: if the design is still open, inspect the codebase yourself, send an `Akuma`, or
have multiple Akumas discuss it in a shared Square (`.square/<topic>.square`) to settle
the approach first (or record a `Debt` if deferring the work). Associating an open `Debt`
at `bind` holds it; acceptance settles it `done`.

## 1. Planning The Work

**What should the combined change look like?**

Design it as if you were implementing it alone. Before splitting the work,
trace one real case across the proposed boundary. Which code already owns the
facts, applies the rules, and transforms the data? Decide what to reuse,
replace, or remove. Two views of the same decision can present it differently
without each making the decision.

**When must a combined delivery split?**

Split into child `kei`s targeting an active parent (`--target kei/<parent>`) if
any of these holds:

- **Stages:** build or verify A before building B on A.
- **Subsystems or lanes:** distinct modules or seams can proceed in parallel or
  under narrower ownership.
- **Reviewability or blast radius:** the diff is too large for a line-by-line
  review in one clean pass, or the Region too broad to expose shortcuts.
- **Decision pivot:** an intermediate result, visual, or measurement must be
  verified or inspected before choosing the next step.

When splitting, even if only the whole should land on `main`, use a parent and
children, not one giant `kei`. Bind the parent for the combined outcome, integration Region,
whole-change `verified` and `reviewed` gates; give children both gates too.
Keep a small, cohesive single-pass change in one `kei`: do not split where it
breaks compilation or forces empty glue commits. Land truly independent `kei`s
at their destination directly; shared checks or files alone need no wrapper.

**What must be agreed before work can proceed in parallel?**

- Run independent work in parallel. Use `region --shared` to see where active
  Contracts plan to write in common, or `region --path <pattern>` to check a
  proposed write.
- In each affected `## Design`, name who owns each shared rule or state,
  what the other side consumes, and the shared types, signatures, and
  invariants. If the seam cannot be fixed up front, establish it in a
  prerequisite `kei`, or keep both sides together in a small bounded `kei`.
  When parallel lanes coordinate shared boundaries or live discoveries, give them a
  shared `.square/<topic>.square` and their participant names up front.

**Where should the changes land, and in what order?**

Choose the right primitive for the dependency shape:

- **Not starting yet - `debt --needs`.** If B should wait until A lands (for
  example because B needs A's landed code without joining A's review scope),
  record B as a `Debt` with `--needs` and `bind` B after A settles. Do not
  pre-bind an idle `Contract` with `--after` on a stale base.
- **Child-into-parent composition - `--target kei/...`.** Commit the parent
  worktree before binding children: each starts from its committed `HEAD`, not
  its uncommitted edits. Children land into the active parent and become part
  of its diff, `verify`, and `review`; targeting does not imply `after`.
  - **Parallel:** bind disjoint or coordinated children from the same parent
    `HEAD`; use `--after` if their landing order matters.
  - **Sequential:** verify, review, and land Stage 1 before binding Stage 2
    from the updated parent `HEAD`. Never pre-bind dependent future stages;
    keep them in the parent's `## Design` or as `Debt` with `--needs`.
    For example, land a model change before binding its dependent adapter.
- **Parallel peer landing order - `--after <kei/...>`.** A and B are
  independent peer deliveries that work and review in parallel, each landing
  into its own destination (`main` or the same parent), where A must settle
  before B (for example cross-file cleanup or landing priority on shared
  files). `--after` creates B's worktree immediately from `--target` without
  copying A's code; it only holds placement and auto-lands ready dependents
  when A is accepted.
- **Combined delivery:** `@aki` holds the parent Contract to kill the Chewing
  Gum Devil without civilian casualties. Both child Contracts target it:
  `@power` rescues the civilians trapped in the gum, and `@denji` kills the
  Devil. Before accepting the parent, `@aki` confirms the Devil is dead and
  every civilian made it out safely.

**Other binding options**

Omitting the target selects the current branch, or no target on a detached HEAD.
`--no-target` binds without a landing target. `bind --fork-of <kei/...>` copies
an existing Contract's terms and target as a fresh starting point (and may
override `--gates`, `--after`, `--target`/`--no-target`, or associate `--debt`).

## 2. Authoring The `Contract` Document

~~~~markdown
# <Delivery title>

## Intent
<Supreme authority: the problem and baseline, the observable outcome that defines
success (including key refusal/failure behavior), and explicit boundaries/non-goals —
independent of implementation mechanics.>

## Design
<Settled approach, seam contracts, data/control flow, and grounded invariants.
Every rigid constraint states who relies on it and what breaks without it;
details serve Intent and are amended if code reality exposes a better path.>

## Region
<Narrowest repository-relative write paths/globs this approach actually edits; trailing / means /**.>

## Verification
```bash timeout=5m
<optional runnable checks; each fence runs in its own clean scratch>
```
~~~~

- **`## Intent` is supreme authority:** write it so a `Deliverer` who discovers
  a flaw in a `## Design` detail still knows what you actually care about, and a
  `Reviewer` can judge whether the world genuinely improved as intended. Avoid
  both vague slogans ("clean up X") and internal implementation checklists
  ("add helper Y", "match exact message Z") — those belong in `## Design` (with
  a reason) or `## Verification` (as runnable checks).
- **Depth bar for `## Design`:** settle the concrete mechanism, seam contracts,
  data/control flow, invariants, and failure handling clearly enough that two
  independent `Deliverers` would not invent incompatible designs.
- **Explain consequential constraints:** name the caller, promise, or failure
  that justifies any rigid restriction. Instead of "keep the receipt unchanged,"
  say which fields a client reads and what can change. If you cannot name who
  relies on a rule, do not freeze it as a hard constraint — `Intent` outranks
  every pre-code guess, and a `Deliverer` should challenge and `amend` a flawed
  detail rather than warp code to satisfy it. Leave private choices open unless
  the outcome depends on them.
- **Structure scales with the change:** a small change needs one tight paragraph
  naming the exact files and functions, their inputs and outputs, and the edge
  cases. A cross-module, stateful, or algorithmic change adds only the
  subsections that carry real decisions (interfaces and seams, data and
  persistence, approach and flow, pseudocode) and omits the rest. Headings
  answer the change; they are not a form to fill.
- **Narrowest `Region`:** list specific repository-relative write paths (including
  new test filenames) or narrow module directories. Leave out files you only
  read and avoid top-level globs such as `src/**` or `tests/**` that can trigger
  noisy overlap warnings. One pattern per line; a trailing `/` means `/**`.
- **Optional read-only extensions (`## References` / `## Context`):** when a
  Contract depends on read-only docs, prior commits, design notes, or
  reproduction evidence that do not belong in write `Region`, add an optional
  `## References` or `## Context` section instead of burying them in a transient
  `spawn` prompt or cluttering `## Design`. Non-reserved `##` sections are
  retained in `.keiyaku/KEIYAKU.md` for both Deliverer and Reviewer and remain
  amendable, while `## Intent` stays supreme authority.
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
from the receipt (run `reconcile` if appointment lagged). For large or
multi-stage work, bind child `kei`s targeting the active parent; verify, review,
and land each stage into its worktree. Continue with `keiyaku-workflow`.
