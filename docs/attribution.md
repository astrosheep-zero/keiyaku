# Attribution

Attribution is the sole durable World-local record of who originated an Akuma,
Contract, or Debt and of provenance for their committed actions. An action can
name its caller, known execution provenance, and the exact fact admitted by its
native owner. A caller can be an Akuma coordinate or an external integration
identity. Provenance is descriptive, never authentication or permission.

A caller's fleet includes entities it originated directly and those originated
by its transitive Akuma descendants in that World. An Akuma from another World
has no local fleet. Fork heritage, standing audiences, and provider sessions
are not caller ancestry. The cut is final: missing origin or provenance is
unknown, not inferred or backfilled from a legacy Soul or other authority.

The native authority commits first. Attribution records its own writes
atomically and serializes competing writers with bounded admission. Failure to
record is diagnostic only; it never blocks or rolls back a committed action.
Contract journals and gates remain identity-blind, Debt Markdown remains
editable without authorship, and Heart retains execution custody independently.
These owners do not depend on Attribution to admit or recover their facts.

Absent storage reads as empty. Corrupt or unsupported storage is explicit
corruption on attribution reads, not emptiness or permission to repair. It does
not fail independent operations that do not ask for provenance. Confirmed
World reset removes known Attribution custody, preserving foreign material and
refusing aliased or incompatible custody paths.
