import { z } from "zod";
import type { DebtPriority, DebtState } from "./document.js";
import { debtIdSchema, type DebtId } from "./identity.js";

/** A producer has completely observed this collection; absence means known empty. */
export function nonEmptyDebtValues<T>(values: readonly T[]): readonly T[] | undefined {
  return values.length === 0 ? undefined : values;
}

export type DebtWarning = string;
export type DebtRetry = "busy" | "concurrent-modification";
export type DebtRefusal =
  | Readonly<{ kind: "refused"; reason: "debt-missing" }>
  | Readonly<{ kind: "refused"; reason: "invalid-graph"; diagnostic: string }>;
export type DebtReadPage<Row> =
  | Readonly<{ kind: "present"; rows?: readonly Row[]; more?: true }>
  | Readonly<{ kind: "absent" }>;

export const debtMutationNormalResultSchema = z
  .strictObject({ kind: z.literal("accepted"), id: debtIdSchema, warning: z.string().exactOptional() })
  .readonly();
export type DebtMutationNormalResult = z.output<typeof debtMutationNormalResultSchema>;
export type DebtMutationResult =
  | DebtMutationNormalResult
  | DebtRefusal
  | Readonly<{ kind: "retry"; reason: DebtRetry }>;
export type DebtChange = "title" | "body" | "note" | "state" | "priority" | "needs";
export type DebtUpdateResult =
  | Readonly<{ kind: "accepted"; changes?: readonly DebtChange[]; warning?: DebtWarning }>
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
  needs?: readonly DebtId[];
  signal?: AbortSignal;
}>;
export type AddDebtDocumentInput = Readonly<{
  markdown: string;
  signal?: AbortSignal;
}>;
export type UpdateDebtInput = Readonly<{
  title?: string;
  body?: string;
  note?: string;
  state?: DebtState;
  priority?: DebtPriority;
  needs?: readonly DebtId[];
  signal?: AbortSignal;
}>;
