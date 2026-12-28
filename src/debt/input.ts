import { formatZodError, KeiyakuError } from "../errors.js";
import { z } from "zod";
import { debtPrioritySchema, debtStateSchema } from "./document.js";
import { canonicalDebtId, debtIdSchema, type DebtId } from "./identity.js";
import type { AddDebtDocumentInput, AddDebtInput, UpdateDebtInput } from "./operations.js";

export function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new KeiyakuError("invalid-input", `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

/** One closed caller object: an object with only the fields its surface names. */
export function fields(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  const recordValue = record(value, label);
  for (const key of Object.keys(recordValue)) {
    if (!allowed.includes(key)) throw new KeiyakuError("invalid-input", `${label} has unknown field: ${key}`);
  }
  return recordValue;
}

export function debtId(value: unknown): DebtId {
  if (typeof value !== "string") throw new KeiyakuError("invalid-input", "debt ID must be a string");
  return canonicalDebtId(value);
}

export function signal(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined;
  if (!(value instanceof AbortSignal)) throw new KeiyakuError("invalid-input", "signal must be an AbortSignal");
  return value;
}

export function text(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new KeiyakuError("invalid-input", `${label} must be a string`);
  return value;
}

const optionalText = z.string().exactOptional();
const titleSchema = z.string().regex(/\S/u, "title must be nonblank");
const idsSchema = z
  .array(debtIdSchema)
  .readonly()
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "Debt needs must not contain duplicates",
  })
  .exactOptional();
export const addDebtInputSchema = z.strictObject({
  title: titleSchema,
  body: optionalText,
  priority: debtPrioritySchema.exactOptional().describe("0 highest; default 2."),
  needs: idsSchema.describe("Prerequisite debt/... IDs."),
});
export const debtBodyEditSchema = z
  .strictObject({
    old: z.string().min(1, "edit old string must be nonempty"),
    new: z.string(),
  })
  .readonly();
export const debtBodyEditsSchema = z
  .array(debtBodyEditSchema)
  .min(1, "edits must contain at least one edit")
  .readonly();

const UPDATE_FIELDS = ["title", "body", "edits", "note", "state", "priority", "needs"] as const;
export const updateDebtInputSchema = z
  .strictObject({
    title: titleSchema.exactOptional(),
    body: optionalText,
    edits: debtBodyEditsSchema
      .exactOptional()
      .describe("Exact substring replacements [{ old, new }] on body; exclusive with body."),
    note: optionalText,
    state: debtStateSchema.exactOptional(),
    priority: debtPrioritySchema.exactOptional().describe("0 highest."),
    needs: idsSchema.describe("Replace prerequisites; [] clears."),
  })
  .refine((value) => UPDATE_FIELDS.some((field) => value[field] !== undefined), {
    message: "update requires at least one field",
  })
  .refine((value) => value.body === undefined || value.edits === undefined, {
    message: "body and edits are mutually exclusive",
  })
  .refine((value) => value.edits === undefined || value.edits.every((edit) => edit.old !== edit.new), {
    message: "debt edit old and new strings must differ",
  });
const signalSchema = z.instanceof(AbortSignal).exactOptional();

function parseDebtInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) throw new KeiyakuError("invalid-input", formatZodError(result.error));
  return result.data;
}

export function addInput(input: unknown): AddDebtInput {
  return parseDebtInput(addDebtInputSchema.extend({ signal: signalSchema }), input);
}

export function addDocumentInput(input: unknown): AddDebtDocumentInput {
  const v = fields(input, ["markdown", "signal"], "addDocument input");
  const markdown = text(v.markdown, "markdown");
  if (markdown === undefined) throw new KeiyakuError("invalid-input", "markdown is required");
  const abort = signal(v.signal);
  return {
    markdown,
    ...(abort === undefined ? {} : { signal: abort }),
  };
}

export function updateInput(input: unknown): UpdateDebtInput {
  return parseDebtInput(updateDebtInputSchema.safeExtend({ signal: signalSchema }), input);
}
