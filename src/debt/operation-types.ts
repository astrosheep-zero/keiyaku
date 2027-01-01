import { z } from "zod";
import type { DebtPriority, DebtState } from "./document.js";
import { debtIdSchema, type DebtNeedId } from "./identity.js";

/** A producer has completely observed this collection; absence means known empty. */
export function nonEmptyDebtValues<T>(values: readonly T[]): readonly T[] | undefined {
  return values.length === 0 ? undefined : values;
}

export type DebtWarning = string;
export type DebtRetry = "busy" | "concurrent-modification";
export type DebtRefusal =
  | Readonly<{ kind: "refused"; reason: "debt-missing" }>
  | Readonly<{ kind: "refused"; reason: "invalid-graph"; diagnostic: string }>;
export const debtMutationNormalResultSchema = z
  .strictObject({
    kind: z.literal("accepted"),
    id: debtIdSchema,
    warnings: z.array(z.string()).readonly().exactOptional(),
  })
  .readonly();
export type DebtMutationNormalResult = z.output<typeof debtMutationNormalResultSchema>;
export type DebtMutationResult =
  | DebtMutationNormalResult
  | DebtRefusal
  | Readonly<{ kind: "retry"; reason: DebtRetry }>;
export type DebtChange = "title" | "body" | "note" | "state" | "priority" | "needs";
export type DebtUpdateResult =
  | Readonly<{ kind: "accepted"; changes?: readonly DebtChange[]; warnings?: readonly string[] }>
  | DebtRefusal
  | Readonly<{ kind: "retry"; reason: DebtRetry }>;
/** Settlement alone retains a private drop refusal; public updates accept every state transition. */
export type SettledDebtResult =
  | Readonly<{ kind: "changed"; cleanup?: DebtWarning }>
  | Readonly<{ kind: "unchanged" }>
  | Readonly<{ kind: "refused"; reason: "debt-missing" }>
  | Readonly<{ kind: "refused"; reason: "invalid-lifecycle-transition"; state: "drop" }>
  | Readonly<{ kind: "retry"; reason: DebtRetry }>;
export type AddDebtInput = Readonly<{
  title: string;
  body?: string;
  priority?: DebtPriority;
  needs?: readonly DebtNeedId[];
  signal?: AbortSignal;
}>;
export type AddDebtDocumentInput = Readonly<{
  markdown: string;
  signal?: AbortSignal;
}>;
export type DebtBodyEdit = Readonly<{
  oldText: string;
  newText: string;
}>;
export type UpdateDebtInput = Readonly<{
  title?: string;
  body?: string;
  edits?: readonly DebtBodyEdit[];
  note?: string;
  state?: DebtState;
  priority?: DebtPriority;
  needs?: readonly DebtNeedId[];
  signal?: AbortSignal;
}>;
