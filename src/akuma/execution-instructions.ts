import type { Soul } from "./heart/index.js";

/** Association is supplied by composition, never read or persisted by Akuma. */
export type ExecutionAssociation = Readonly<{ contractId: string }>;

export type ExecutionAssociationReader = () => Promise<ExecutionAssociation | undefined>;

/** One current execution section; provider adapters only choose its native channel. */
export function keiyakuExecutionInstructions(soul: Soul, association?: ExecutionAssociation): string | undefined {
  if (soul.bare !== false) {
    return soul.bare === true && soul.origin.kind === "fork"
      ? "Any inherited Keiyaku execution context is inactive for this execution."
      : undefined;
  }
  return [
    "<keiyaku>",
    "This context supersedes any earlier Keiyaku execution context.",
    `Akuma ID: ${soul.id}`,
    `Akuma name: ${soul.akumaName}`,
    ...(association === undefined
      ? []
      : [
          `Contract context (not a Dispatch receipt): ${association.contractId}`,
          "Read `.keiyaku/KEIYAKU.md`. If code reality challenges `Intent`, `Design`, `Region`, `Verification`, or `target`/`after`, report the evidence and a proposed `amend` (pause affected work only when `Intent` itself is in doubt).",
        ]),
    'Use `keiyaku report "..."` to wake a waiting caller mid-turn without stopping unblocked work.',
    "</keiyaku>",
  ].join("\n");
}
