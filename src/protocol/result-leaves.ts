import { z } from "zod";
import { gate, requirementId, type ChangeId, type DeliverData, type SnapshotId } from "../core/facts/types.js";
import { changeIdSchema, snapshotIdSchema } from "../git/identity.js";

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
export const candidateContentChangeSchema = z
  .strictObject({
    kind: z.literal("candidate-content-changed"),
    target: z.string().exactOptional(),
    previousChange: changeIdSchema,
    currentChange: changeIdSchema,
  })
  .readonly();
export const snapshotChangeSchema = z
  .strictObject({
    kind: z.literal("snapshot-changed"),
    previousSnapshot: snapshotIdSchema,
    currentSnapshot: snapshotIdSchema,
  })
  .readonly();
export const gateStaleReasonSchema = z.union([candidateContentChangeSchema, snapshotChangeSchema]);
export const gateCurrentSchema = z.union([
  z.strictObject({ kind: z.literal("missing") }).readonly(),
  z
    .strictObject({
      kind: z.literal("attested"),
      verdict: verdictSchema,
      at: z.string(),
      summary: z.string().exactOptional(),
    })
    .readonly(),
  z
    .strictObject({
      kind: z.literal("stale"),
      priorVerdict: verdictSchema,
      reason: gateStaleReasonSchema.exactOptional(),
    })
    .readonly(),
  z.strictObject({ kind: z.literal("applicability-pending"), priorVerdict: verdictSchema }).readonly(),
]);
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
