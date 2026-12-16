import { createHash } from "node:crypto";
import type { Preparation } from "../core/decide.js";
import {
  gate,
  requirementId,
  type AttestationData,
  type DocumentSegmentKey,
  type Gate,
  type RequirementId,
  type SnapshotId,
} from "../core/facts/types.js";
import { dependencyKeys } from "../core/subject.js";

export type VerificationExecutor = "bash" | "zsh" | "pwsh";

export type VerificationDeclaration = Readonly<{
  readonly executor: VerificationExecutor;
  readonly script: string;
  readonly timeoutMs?: number;
}>;

export type VerificationDefinition = Readonly<{
  readonly segment: DocumentSegmentKey;
  readonly declarations: readonly VerificationDeclaration[];
}>;

export type VerificationDeclarationRefusal = Readonly<{ kind: "verification-declaration-invalid" }>;

export type VerificationDeclarationPreparation = Preparation<VerificationDefinition, VerificationDeclarationRefusal>;

export const VERIFIED = gate("verified");

/** Recover tested snapshots without judging the currency or verdict of the testimony. */
export function attestedVerificationSnapshots(data: AttestationData): readonly SnapshotId[] {
  if (data.gate !== VERIFIED) return [];
  return dependencyKeys(data.subject).flatMap((key) => (key.kind === "snapshot" ? [key.value] : []));
}

/** The display index and surrounding document never participate in execution identity. */
export function verificationRequirement(declaration: VerificationDeclaration): RequirementId {
  const content = JSON.stringify([declaration.executor, declaration.script, declaration.timeoutMs ?? null]);
  return requirementId(`verification:sha256:${createHash("sha256").update(content).digest("hex")}`);
}

/** Identical declarations share evidence; display the first position for that requirement. */
export function verificationPositions(
  declarations: readonly VerificationDeclaration[] = [],
): ReadonlyMap<RequirementId, number> {
  const positions = new Map<RequirementId, number>();
  declarations.forEach((declaration, index) => {
    const requirement = verificationRequirement(declaration);
    if (!positions.has(requirement)) positions.set(requirement, index + 1);
  });
  return positions;
}

export function singletonRequirement(declaredGate: Gate): RequirementId {
  return requirementId(`gate:${declaredGate}`);
}

export function gateRequirements(
  gates: readonly Gate[],
  definition: VerificationDefinition | null,
): Readonly<Record<string, readonly RequirementId[]>> {
  return Object.fromEntries(
    gates.map((declaredGate) => [
      declaredGate,
      declaredGate === VERIFIED
        ? [...new Set(definition?.declarations.map(verificationRequirement) ?? [])]
        : [singletonRequirement(declaredGate)],
    ]),
  );
}

export function prepareVerificationDeclaration(
  definition: VerificationDefinition | null,
): VerificationDeclarationPreparation {
  if (definition !== null && definition.declarations.length > 0) return { kind: "prepared", data: definition };
  return {
    kind: "refused",
    refusal: { kind: "verification-declaration-invalid" },
  };
}
