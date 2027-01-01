# Alias

Alias is the sole authority for movable, world-local human selectors that point
at Akuma identities. Alias names share Akuma's bounded canonical name admission;
the selector marker distinguishes a reference, not the caller's naming intent.
Previously admitted selector spellings remain readable, but new assignments use
the shared admission. It is convenience, not Akuma identity, lineage, Dispatch,
lifecycle, or a durable property of an Akuma. Selector grammar belongs to
[model.md](model.md).

## Durable Mapping

Each Akuma World has one canonical Alias mapping authority. A missing mapping is
empty. Alias alone owns its storage, decoding, reads, and moves. Corrupt,
noncanonical, or unsupported durable data raises an `authority-corruption` `KeiyakuError`; it
is never partly read, silently repaired, or replaced by a cached registry.

Moving an alias replaces or creates exactly that selector's target and reports
the prior target when present. It does not inspect the Akuma's heart, append an
event log, inherit aliases, maintain a reverse index, or probe target existence.
Once inactive retention has confirmed eligibility, Alias removes all bindings
to that Akuma in one durable update under Alias custody, leaving unrelated
bindings unchanged. Retirement does not remove Akuma custody until that update
is confirmed, so a failed update leaves custody for a later sweep to retry.
If removal subsequently fails, the cleared bindings are not restored; cleanup
with no matching bindings is a no-op.

## Concurrency And Boundary

Alias writers serialize a fresh complete read, one mapping update, and durable
same-directory replacement under one world-local coordination boundary. Readers
do not take that writer lock and see either a complete previous mapping or a
complete replacement, never a partial write. The coordination mechanism carries
no Alias fact and does not become a second in-memory or SQLite authority.

Only Alias persists Alias state. Akuma, Dispatch, Contract, Debt, Git, Settings,
and CLI do not own it. Library may sequence a move after Akuma birth, but a
later Alias failure cannot erase the born Akuma or published Dispatch.
