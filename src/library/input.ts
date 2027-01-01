import { z } from "zod";
import { KeiyakuError } from "../errors.js";
import { verificationDefinition } from "../document/decode.js";
import type { DecodedContractDocument } from "../document/types.js";
import { contractId, type ContractId, type ContractTerms, type Gate } from "../core/facts/types.js";
import { canonicalDebtId, type DebtId } from "../debt/identity.js";
import type { DocumentDerivation } from "../protocol/operations.js";
import { gateRequirements, prepareVerificationDeclaration } from "../verification/declaration.js";

export const amendEditSchema = z
  .strictObject({
    oldText: z.string().min(1, "edit oldText must be nonempty"),
    newText: z.string(),
  })
  .readonly();

export const amendEditsSchema = z.array(amendEditSchema).min(1, "edits must contain at least one edit").readonly();

export const amendInputSchema = z
  .strictObject({
    reason: z.string().regex(/\S/u, "amend reason must be nonblank"),
    target: z
      .string()
      .refine((value) => value.trim() !== "", "target must be nonblank")
      .nullable()
      .exactOptional(),
    edits: amendEditsSchema.exactOptional(),
    after: z.array(z.string()).readonly().exactOptional(),
    gates: z.array(z.string()).readonly().exactOptional(),
  })
  .refine(
    ({ edits, target, gates, after }) =>
      edits !== undefined || target !== undefined || gates !== undefined || after !== undefined,
    "amend requires at least one of edits, target, gates, or after",
  );

export function requireMarkdown(value: unknown, label = "markdown"): string {
  if (typeof value !== "string") throw new KeiyakuError("invalid-input", `${label} must be a string`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Core contract parsing stays foundational; the caller boundary declares the category once. */
export function callerContractId(value: string): ContractId {
  try {
    return contractId(value);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "contract ID is invalid";
    throw new KeiyakuError("invalid-input", message, { cause });
  }
}

export function requireInput(value: unknown, label: string, allowed?: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) throw new KeiyakuError("invalid-input", `${label} must be an object`);
  if (allowed !== undefined) {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) throw new KeiyakuError("invalid-input", `${label} has unknown field: ${key}`);
    }
  }
  return value;
}

export function debtOption(value: unknown): DebtId | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new KeiyakuError("invalid-input", "debt must be a DebtId");
  return canonicalDebtId(value);
}

export function nonblank(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new KeiyakuError("invalid-input", `${label} must be a nonblank string`);
  }
  return value;
}

export function optionalNonblank(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return nonblank(value, label);
}

export function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new KeiyakuError("invalid-input", `${label} must be a boolean`);
  return value;
}

export function optionalSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined;
  if (!(value instanceof AbortSignal)) throw new KeiyakuError("invalid-input", "signal must be an AbortSignal");
  return value;
}

export function normalizedList<T>(values: unknown, label: string, brand: (value: string) => T): readonly T[] {
  if (values === undefined) return [];
  if (!Array.isArray(values)) throw new KeiyakuError("invalid-input", `${label} must be an array`);
  return values.map((value, index) => {
    if (typeof value !== "string") throw new KeiyakuError("invalid-input", `${label}[${index}] must be a string`);
    return brand(value);
  });
}

export function contractTerms(
  document: DecodedContractDocument,
  gates: readonly Gate[],
  after: readonly ContractId[],
): ContractTerms {
  return {
    document: document.document,
    segments: document.segments,
    gates,
    requirements: gateRequirements(gates, verificationDefinition(document)),
    after,
  };
}

export function documentDerivation(document: DecodedContractDocument): DocumentDerivation {
  return {
    document: document.document.key,
    bytes: document.document.bytes,
    title: document.title,
    verification: prepareVerificationDeclaration(verificationDefinition(document)),
  };
}
