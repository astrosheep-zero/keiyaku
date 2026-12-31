# World

World is the shared directory coordinate for Debt and Akuma products and
project-level Settings and Kanshi reads. A Git repository determines one World,
but World owns neither Git nor product facts.

## Coordinate

World resolution is an asynchronous edge operation. It provides the current
resolved World, the non-writing candidate it would establish, and an explicit
establish action. Reading resolution never changes the filesystem; establishment
creates only the selected World marker. Repository invocation selects the
canonical primary-worktree World, while a non-repository invocation may use the
nearest existing marker or establish its invocation directory. Home and the
filesystem root follow the same rules as every other directory; marker
discovery applies the same nearest-ancestor rule through the filesystem root.

An explicit World construction establishes exactly its selected existing
directory and never climbs. Exact proof is the read-only capability boundary for
raw coordinates: it accepts only the canonical physical directory supplied by
the caller, never substitutes an ancestor, follows an alias, or creates a
marker. Outer operations prove raw process, transport, and JavaScript values
once before any product effect; product constructors consume the minted World
coordinate and do not resolve paths or inspect the current directory. A minted
coordinate also answers whether its World marker currently exists; that
observation is read-only and never establishes, climbs, or substitutes a
directory.

The invocation directory is edge input, never persisted identity. Home and the
filesystem root are ordinary coordinates, not special World kinds. Linked and
managed worktrees of one repository share their World; no marker can split that
product identity. Execution working directories remain a separate Akuma concern.
Different repositories are different Worlds and are never combined into a
synthetic aggregate observation.

## Product Boundaries

Debt, Akuma runtime, Attribution, Settings, and Kanshi retain their own
boundaries. World only supplies their shared coordinate. Git discovery
and an explicit Contract repository are separate concerns: selecting a Contract
repository never rewrites the invocation World, and a Contract-selected Akuma
operation does not scan or substitute another World.

Plugins may receive validated, declared World-relative paths as their own
custody. Those paths remain ordinary project bytes rather than Keiyaku management
data; World grants no plugin a raw coordinate resolver, and plugin use never
extends the reset scope without an explicit owner adoption.

## Keiyaku-Owned Data Reset

`nuke` resets Keiyaku-owned management data for exactly one resolved World. It
is not repository cleanup or a generic directory teardown. World owns the reset
scope, literal confirmation, preservation rule, and one public execution answer;
each product owner deletes only its own custody.

Missing confirmation and a confirmation that differs from the resolved World
are typed refusals before every owner effect. Confirmed reset stops live writers
then independently invokes owner-local deletion. An operationally stopped owner remains
retryable under the same literal confirmation, but reset creates no preview,
token, snapshot hash, prompt, world-wide transaction, ledger, backup, trash,
undo, or lifecycle simulation.

Only recognized Keiyaku management custody in the selected World is in scope,
including [Attribution](attribution.md). Repository source and business refs,
ordinary worktree contents, authored settings, global resources, unknown files, and foreign
worktrees remain. A marker or directory disappears only after its owner leaves
it empty. Unrecognized bytes within an otherwise known management area remain
preserved; reset never adopts arbitrary files merely because they lie nearby.

World composition has no fixed cross-owner deletion order, storage inventory, or
residue-specific knowledge. Git alone applies its state-first local reset rule;
that rule does not create a World-wide lock or transaction.

A confirmed reset reports owner-confirmed removals and every owner stop in
one World answer. A required stop is a failed reset, with retryability when the
stop is operational; optional residue remains a warning. World reset owns that answer independently of
Contract admission and evidence custody. It does not invent Contract identity,
head, journal facts, or another reset authority. Owner completion and retirement
are independently awaited even when another owner fails; each confirmed removal
remains visible before later cleanup or coordination fails. A stopped or partial
answer distinguishes an owner attempted with no removals from one whose deletion
was never attempted or whose effects are unknown. Required deletion stops and
optional coordination residue retain their different meanings.
Unexpected failures and authority corruption remain exceptional with the first
native cause and all known reset evidence. No answer permits deletion while
live writer custody remains unproven.
