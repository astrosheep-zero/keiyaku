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
