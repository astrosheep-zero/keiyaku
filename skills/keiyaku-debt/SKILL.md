---
name: keiyaku-debt
description: >-
  Read when recording, ordering with `needs`, or settling confirmed unresolved
  work in `Debts`; a `Debt` needs no closed design.
---

# Keiyaku Debt

A `Debt` records confirmed unresolved work and its prerequisites (`open`, `done`, `drop`) without requiring a
closed design, so a confirmed problem or prerequisite can outlive the current conversation while transient scratch
plans stay in session notes.

## 1. Recording A Useful `Debt`

- **Self-contained body:** enough concrete evidence (files, symbols, repro, or why work was deferred) that a future
  reader can act on it cold.
- **Priority (`0..3` ascending):** `0` is highest urgency; catalogue rows use priority and then complete identity
  order.
- **No mirror `Debts`:** never create a `Debt` just to mirror an already-bound `kei`.

## 2. Relationships And Readiness

Only `needs` orders work: a `Debt` with unresolved `needs` is `blocked`, and becomes `ready` once every
prerequisite is `done` or `drop`. Use `debt --needs` for work that should wait for prerequisites before binding a
`Contract`, rather than pre-binding an idle `Contract --after` on a stale base. Two `Debts` sharing a `Region`, or
merely related, are no reason to add `needs`.

`keiyaku show <debt/...>` takes an explicit selector and displays current prerequisites with their availability;
native readiness and blocked views interpret unresolved `needs`. Creation starts `open` (use `debt add -` or
`debt.addDocument` to import either YAML frontmatter plus body or plain `# <Title>` Markdown in one step, or
`debt add <TITLE> --body -` to pipe body text); updates replace supplied values completely (or apply exact
unique body edits with `--old`/`--new` or a JSON array of `{ oldText, newText }` edits on stdin with `-`,
mutually exclusive with whole-body replacement),
preserve omitted ones, and set disposition or its current explanation. Every state can be
reopened or changed, and reopening a prerequisite blocks open dependents again. The explanation is current
context, not history. Run `debt doctor` to check the ledger for broken prerequisites or authority inconsistencies
without mutating anything.

## 3. World Ledger And `Contract` Settlement

- **World ledger:** `ls debt/` lists open work across the World, its selection option adding terminal work; a
  specific `Debt` is its complete flat `debt/<id>` identity, and a managed worktree shares its repository's ledger.
- **`Contract` settlement:** associating a `Debt` when binding a `kei` holds it; accepting the `kei` marks it
  `done`, while abandoning releases the association without changing its disposition, and a released association
  is not restored by an explicit reopen.
