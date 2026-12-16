import { z } from "zod";
import {
  gate,
  requirementId,
  type ChangeId,
  type DeliverData,
  type RequirementId,
  type SnapshotId,
} from "../core/facts/types.js";
import type { GateReport } from "../core/facts/gate.js";
import { changeIdSchema, snapshotIdSchema } from "../git/identity.js";
import { VERIFIED } from "../verification/declaration.js";

export const gateSchema = z.string().transform((value, context) => {
  try {
    return gate(value);
  } catch {
    context.addIssue({ code: "custom", message: "invalid gate" });
    return z.NEVER;
  }
});
export type DeliveryIdentity = Readonly<{
  candidate: SnapshotId;
  integration: SnapshotId;
  contentId: ChangeId;
  admission?: "reused";
  previousContentId?: ChangeId;
}>;
export function compactDelivery(delivery: DeliverData, reused = false, previousContentId?: ChangeId): DeliveryIdentity {
  return {
    candidate: delivery.tenderSnapshot,
    integration: delivery.integration.snapshot,
    contentId: delivery.integration.changeId,
    ...(reused ? { admission: "reused" } : {}),
    ...(previousContentId === undefined ? {} : { previousContentId }),
  };
}
export const verdictSchema = z.enum(["satisfied", "unsatisfied"]);
export const gateStaleReasonSchema = z
  .strictObject({
    kind: z.enum(["candidate-content-changed", "snapshot-changed"]),
    target: z.string().exactOptional(),
    previousChange: changeIdSchema.exactOptional(),
    currentChange: changeIdSchema.exactOptional(),
    previousSnapshot: snapshotIdSchema.exactOptional(),
    currentSnapshot: snapshotIdSchema.exactOptional(),
  })
  .readonly();
export const gateCurrentSchema = z
  .strictObject({
    kind: z.enum(["missing", "attested", "stale", "applicability-pending"]),
    verdict: verdictSchema.exactOptional(),
    at: z.string().exactOptional(),
    summary: z.string().exactOptional(),
    priorVerdict: verdictSchema.exactOptional(),
    reason: gateStaleReasonSchema.exactOptional(),
  })
  .readonly();
export const requirementIdSchema = z
  .string()
  .min(1)
  .transform((value) => requirementId(value));
export const requirementReportSchema = z
  .strictObject({ requirement: requirementIdSchema, current: gateCurrentSchema })
  .readonly();
export const gateReportSchema = z
  .strictObject({
    gate: gateSchema,
    current: z.enum(["missing", "stale", "satisfied", "unsatisfied", "applicability-pending"]),
  })
  .readonly();

export const requirementProblemSchema = z
  .strictObject({
    gate: gateSchema,
    requirement: requirementIdSchema,
    state: z.enum(["missing", "unsatisfied", "stale", "applicability-pending"]),
    index: z.number().int().positive().exactOptional(),
    priorVerdict: verdictSchema.exactOptional(),
    summary: z.string().exactOptional(),
    staleReason: z.enum(["snapshot-changed", "candidate-content-changed"]).exactOptional(),
  })
  .readonly();
export type RequirementProblem = z.output<typeof requirementProblemSchema>;
export const unmetRequirementsSchema = z.array(requirementProblemSchema).min(1).readonly();

type Verdict = z.output<typeof verdictSchema>;
export type CompactUnmetRequirement = Readonly<
  { requirement: RequirementId; index?: number } & (
    | { state: "missing" | "unsatisfied" }
    | { state: "applicability-pending"; priorVerdict: Verdict }
    | { state: "stale"; priorVerdict: Verdict; staleReason?: z.output<typeof gateStaleReasonSchema>["kind"] }
  )
>;
type CompactRequirementEvidence = CompactUnmetRequirement & Readonly<{ summary?: string }>;

/** Keep unmet evidence in its judged order. Thin reads omit testimony prose. */
export function compactUnmetRequirements(
  report: GateReport,
  positions?: ReadonlyMap<RequirementId, number>,
  includeSummary = false,
): readonly CompactRequirementEvidence[] {
  if (report.satisfied) return [];
  return report.requirements.flatMap(({ requirement, current }): CompactRequirementEvidence[] => {
    const index = report.gate === VERIFIED ? positions?.get(requirement) : undefined;
    const coordinate = { requirement, ...(index === undefined ? {} : { index }) };
    switch (current.kind) {
      case "missing":
        return [{ ...coordinate, state: current.kind }];
      case "attested":
        return current.verdict === "satisfied"
          ? []
          : [
              {
                ...coordinate,
                state: "unsatisfied",
                ...(includeSummary && current.summary !== undefined ? { summary: current.summary } : {}),
              },
            ];
      case "applicability-pending":
        return [{ ...coordinate, state: current.kind, priorVerdict: current.priorVerdict }];
      case "stale":
        return [
          {
            ...coordinate,
            state: current.kind,
            priorVerdict: current.priorVerdict,
            ...(current.reason === undefined ? {} : { staleReason: current.reason.kind }),
          },
        ];
    }
  });
}

export function unmetGateProblems(
  reports: readonly GateReport[],
  positions?: ReadonlyMap<RequirementId, number>,
): readonly RequirementProblem[] {
  return reports.flatMap((report) =>
    compactUnmetRequirements(report, positions, true).map((evidence) => {
      if (evidence.state !== "stale") return { gate: report.gate, ...evidence };
      // Placement and preview report stale evidence, not its superseded verdict.
      const { priorVerdict: _, ...stale } = evidence;
      return { gate: report.gate, ...stale };
    }),
  );
}
