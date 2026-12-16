# Dispatch

Dispatch is the sole Akuma-to-Contract association authority. It connects two
otherwise independent products: Akuma neither stores Contract identity nor
reads Dispatch, and Contract lifecycle neither reads nor changes Dispatch. A
Dispatch fact says only which Contract an Akuma was sent for. It has no World
identity, global registry, reverse index, or cross-repository meaning.

## Immutable Authority

An Akuma has at most one immutable Dispatch fact. Dispatch alone owns its
private Git storage, canonical decoding, targeted and complete reads, and
publication. All reads judge a fact by its occupied slot, object evidence, and
canonical current bytes in one frozen Git observation. Authoritative reads
refuse corrupt authority; neither observation nor publication repairs it or
accepts older representations. Exact absence requires observing the requested
slot: an unreadable or obstructing ancestor does not establish absence.

Optional complete-source observation retains every proved fact when individual
occupied slots are proved corrupt, including a directory occupying a slot.
The omitted extent and one deterministic bounded cause remain explicit even
when no fact survives. A match is positive evidence; no match establishes
absence only with complete coverage. An exact association observation can
prove absence at its own slot despite unrelated corruption. Unavailable root
or enumeration evidence and failed object acquisition cannot establish local
corruption or supply partial facts. Cancellation and resource retirement retain
their own failure boundaries.

Contract history pages enrich only readable journals, from the same frozen
observation. A Dispatch enriches the journal record it follows in chronological
order and never supplies, renumbers, or consumes a journal address or page
bound. Partial coverage preserves proved associations; an unavailable source
leaves the readable journal with explicit unavailability. Exact journal access
does not request this enrichment.

Membership is exact Contract identity. This projection creates no Contract
back-pointer, Akuma-history expansion, second timestamp, or reverse index.
Failed publication creates no Dispatch event.

## Publication

Dispatch publishes through Git's shared private-state custody and its atomic
currentness/read-back law. The same Akuma-to-Contract association is idempotent
and keeps its original recorded time. A different Contract for that Akuma is a
typed conflict and never rewrites authority. An uncertain publication is judged
only by durable read-back; Dispatch adds no private retry loop, product lock,
contention result, or Git-prose parser.

Library may sequence Dispatch after Akuma birth or fork and expose its outcome.
A later Dispatch failure never rolls back a born Akuma or another published
fact.

## Boundary

Git carries Dispatch bytes without decoding them. Dispatch depends only on the
identity owners and Git's private-state capability. Core, protocol, Contract,
Debt, Alias, Settings, and Akuma do not gain Dispatch storage or a generic
association/event mechanism.
