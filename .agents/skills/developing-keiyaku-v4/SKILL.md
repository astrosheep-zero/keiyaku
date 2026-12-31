---
name: developing-keiyaku-v4
description: Use when developing, reviewing, or coordinating work in the Keiyaku v4 repository. Follow the v4 authority law, debt board, and the narrow Faye escalation rules below.
---

# Developing Keiyaku v4

This is the operating guide for the clean v4 rewrite. Read it together with
`docs/README.md` and every owner document it names. The v4 repository is
`/Users/astrosheep/Developer/keiyaku-v4`; do not accidentally operate on the
legacy repository at `/Users/astrosheep/Developer/keiyaku`.

## Authority Workflow

- Read the root authority registry and the owner document before touching code.
- Keep concrete product decisions in their owning root document; skills, debts,
  Square discussion, source code, and tests provide procedure or evidence only.
- Before designing a mechanism, inspect the repository's existing dependencies
  and Keiyaku's current use of them for a primitive that already satisfies the
  named invariant. Prefer that primitive. Build a custom mechanism only after a
  concrete failing case proves the existing answer insufficient; do not wrap a
  mature dependency in a parallel identity, codec, or adjudicator merely
  because its relevant option has not yet been checked.
- If a requested behavior is not settled by the owner document, stop the
  dependent implementation and report the smallest concrete authority gap.
- Keep the current-version-only cut: port evidence selectively, never because
  a v3 abstraction already exists.

### Owner chapter scope

An owner chapter is a law book, not a specification dump. It records product
spirit, durable invariants, deliberate refusals, conceptual caller and
persistence semantics, and the ownership boundaries needed to keep one
authority. It explains what must remain true, who judges it, and which states
are intentionally impossible. It never mirrors executable grammar, schemas,
field or byte layouts, configuration or output shapes, source files, tests,
private symbols, path maps, provider dialects, or implementation control flow.
Literal user-facing grammar belongs to executable leaf help and source. When a
chapter grows, delete implementation narration and duplicated law before
considering any maintainability exemption. A per-file exemption is appropriate
only when the remaining text is genuinely irreplaceable law for that owner,
not when a spec or code summary was left in place.

## Repository and debt commands

Always select the v4 repository explicitly:

```bash
keiyaku -C /Users/astrosheep/Developer/keiyaku-v4 ls debt/
keiyaku -C /Users/astrosheep/Developer/keiyaku-v4 show <debt-id>
```

Use the debt board for confirmed unresolved work and its prerequisites, not
plans or execution progress. A Debt is optional and is never required merely
because a bounded Contract will be delivered. Do not create a Debt that only
duplicates a Contract objective. A Debt is open, done, or dropped; it is never a
contract binding. `bind --debt <debt/...>` atomically installs the optional
Settlement-owned DebtHolder. Contract acceptance settles the current held Debt
to `done`, while abandonment releases it. Otherwise bind without `--debt`.

Contract gate selections accept literal gates and configured bundles together.
Use `--gates ""` for an explicit empty selection. Read `bind --help` and
`amend --help` for defaults, expansion, and replacement semantics.

## Akuma dispatch

Use the bundled `keiyaku-akuma` skill for dispatch and observation, and
`keiyaku-workflow` for Contract commissioning and delivery.

### Authority-grounded briefs

Every implementation brief must cite the exact current law or owning document
that defines the behavior being implemented. A debt records unresolved work
and its prerequisites; it is not a plan or design authority. Draft code, v3 precedent, Square discussion, and a
worker's "reasonable default" do not authorize product or architecture choices.

A worker may decide only truly local implementation details: equivalent private
control flow, local names, helper placement, or minimal fixture construction.
A choice is design, not implementation detail, if it can change public commands
or output, persisted data, authority or ownership, module/data-flow direction,
failure/retry/recovery/concurrency semantics, complexity class, or process
topology.

If the owner documents do not determine such a choice, the worker stops at a
precise gap report and does not implement an assumption. Investigation and
design lanes may produce evidence or a proposal, but dependent implementation
starts only after the settled decision is written into its owning root document.
The coordinator must enforce this boundary in the brief and
when reviewing the returned diff.

Inspect `git status` before and after each lane. Workers must not revert
unrelated user changes; the coordinator reviews the combined diff and owns the
accepted commit.

## When to involve Faye

Faye is an architecture judge, not a per-commit reviewer or progress channel.
Use Square and ask Faye only for one of these cases:

1. A genuine architecture ambiguity or cross-module invariant that local code
   and existing law cannot settle.
2. A large simplification, deletion, or irreversible model cut.
3. A product/architecture milestone with concrete diff, tests, or runtime
   evidence that gives Faye something material to object to.

Before asking, inspect the current Square history and local source. Send one
self-contained question with the current data flow, authority boundaries,
verified evidence, exact decision needed, and the consequences of each
unresolved interpretation. Do not ask Faye to re-approve ordinary commits or
repeat a settled ruling. After a usable ruling, implement it and update the
owning root document in the same accepted change when it is durable architecture.

## Delivery loop

1. Read `docs/README.md`, the owning root document, and neighboring code before editing.
2. Add or update a Debt only for confirmed unresolved work;
   otherwise bind a bounded delivery directly.
3. Write every settled design into the owning root document before implementation.
4. Keep changes small, run focused tests first, then source-only typecheck and
   broader tests proportional to the risk.
5. Review the combined diff for second authorities, dead compatibility code,
   duplicated lifecycle gates, and accidental v3 import.
6. Commit only the coherent accepted slice; leave unrelated dirty files alone.

### Test priority

Test the product's normal end-to-end path first: the lifecycle a caller is
expected to use, including the handoff between admission, physical effects,
terminal settlement, and the next read or reconcile. A green collection of
edge cases does not compensate for a missing happy path. For every lifecycle
effect, verify the ordinary sequence and the first retry or restart boundary
that a real caller reaches.

Add a refusal, race, restart, or unknown-input test only when the changed
behavior introduces that concrete risk. Do not manufacture a test matrix,
duplicate setup, or paranoid branch coverage to make numbers look complete.
Each test must expose a user-visible invariant or a real custody/lifecycle
failure, and the smallest useful regression must be preferred.

Use `apply_patch` for manual edits. Never use destructive Git commands to clean
up a worktree you do not own.
