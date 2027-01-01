import { z } from "zod";

export type KeiyakuErrorCategory = "invalid-input" | "authority-corruption" | "aborted" | "internal";

export type KeiyakuErrorCode =
  | "authority-corruption"
  | "debt-authority-corruption"
  | "heart-authority-corruption"
  | "no-git-world"
  | "invalid-world"
  | "settings"
  | "usage"
  | "contract-document"
  | "akuma-name"
  | "akuma-address"
  | "akuma-busy"
  | "akuma-not-born"
  | "akuma-workdir-missing"
  | "akuma-kill"
  | "akuma-observation"
  | "akuma-provider";

export type NextCall = Readonly<{ verb: "ls"; input: Readonly<{ selector: "names" }> }>;

/** Receipt types are augmented by the composition owner without an upward dependency. */
export interface KeiyakuErrorOptions extends ErrorOptions {
  readonly code?: KeiyakuErrorCode;
  readonly next?: NextCall;
}

export class KeiyakuError extends Error {
  readonly category: KeiyakuErrorCategory;
  declare readonly code?: KeiyakuErrorCode;
  declare readonly next?: NextCall;

  constructor(category: KeiyakuErrorCategory, message: string, options: KeiyakuErrorOptions = {}) {
    super(message, options);
    this.name = new.target.name;
    this.category = category;
    Object.defineProperty(this, "category", { writable: false, configurable: false });
    if (options.next !== undefined) {
      const next = Object.freeze({ ...options.next, input: Object.freeze({ ...options.next.input }) });
      Object.defineProperty(this, "next", { value: next, enumerable: true });
    }
    for (const [key, value] of Object.entries(options)) {
      if (key !== "cause" && key !== "next" && value !== undefined)
        Object.defineProperty(this, key, {
          value: typeof value === "object" && value !== null ? Object.freeze(value) : value,
          enumerable: true,
        });
    }
  }
}

/** Attach independently confirmed evidence without editing the original error or losing its owner fields. */
export function attachErrorEvidence(
  reason: unknown,
  evidence: KeiyakuErrorOptions,
  signal?: AbortSignal,
  cause: unknown = reason,
): KeiyakuError {
  const {
    name: _name,
    category: _category,
    ...owner
  } = reason instanceof KeiyakuError ? reason : ({} as Partial<KeiyakuError>);
  return new KeiyakuError(errorCategory(reason, signal), reason instanceof Error ? reason.message : String(reason), {
    ...owner,
    ...evidence,
    cause,
  });
}

export function isKeiyakuError(error: unknown, code?: KeiyakuErrorCode): error is KeiyakuError {
  return error instanceof KeiyakuError && (code === undefined || error.code === code);
}

export function errorCategory(error: unknown, signal?: AbortSignal): KeiyakuErrorCategory {
  if (error instanceof KeiyakuError) return error.category;
  if (signal?.aborted === true && error === signal.reason) return "aborted";
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return "aborted";
  return "internal";
}

export type ZodIssueLike = Readonly<{
  code: string;
  path: readonly PropertyKey[];
  message: string;
  errors?: readonly (readonly ZodIssueLike[])[];
}>;

function issuePath(issue: ZodIssueLike): string {
  return issue.path.map(String).join(".");
}

function selectIssues(issues: readonly ZodIssueLike[]): readonly ZodIssueLike[] {
  const byPath = new Map<string, ZodIssueLike[]>();
  for (const issue of issues) {
    const key = issuePath(issue);
    const group = byPath.get(key);
    if (group === undefined) byPath.set(key, [issue]);
    else group.push(issue);
  }
  const selected: ZodIssueLike[] = [];
  for (const group of byPath.values()) {
    const specific = group.filter((issue) => issue.message !== "Invalid input");
    const candidates = specific.length > 0 ? specific : group;
    const custom = candidates.filter((issue) => issue.code === "custom");
    selected.push(...(custom.length > 0 ? custom : candidates));
  }
  return selected;
}

function inputKeys(schema: z.core.$ZodType): string[] {
  if (schema instanceof z.ZodObject) return Object.keys(schema.shape);
  if (schema instanceof z.ZodUnion) return schema.options.flatMap(inputKeys);
  if (schema instanceof z.ZodReadonly || schema instanceof z.ZodOptional || schema instanceof z.ZodExactOptional)
    return inputKeys(schema.unwrap());
  if (schema instanceof z.ZodPipe) return inputKeys(schema.in instanceof z.ZodTransform ? schema.out : schema.in);
  return [];
}

function formatZodIssue(issue: ZodIssueLike, keyHint: string): string {
  const path = issuePath(issue);
  if (issue.code === "invalid_union" && issue.errors !== undefined && issue.errors.length > 0) {
    const branches = [
      ...new Set(
        issue.errors
          .map((branch) =>
            selectIssues(branch)
              .map((child) => formatZodIssue(child, issue.path.length === 0 ? keyHint : ""))
              .join("; "),
          )
          .filter((text) => text.length > 0),
      ),
    ];
    if (branches.length > 0) {
      const joined = branches.join(" or ");
      return path.length === 0 ? joined : `${path}: ${joined}`;
    }
  }
  const message =
    issue.path.length === 0 && issue.code === "unrecognized_keys" ? issue.message + keyHint : issue.message;
  return path.length === 0 ? message : `${path}: ${message}`;
}

export function formatZodError(error: Readonly<{ issues: readonly ZodIssueLike[] }>, schema?: z.core.$ZodType): string {
  if (error.issues.length === 0) return "invalid input";
  const keys = schema === undefined ? [] : [...new Set(inputKeys(schema))];
  const keyHint = schema === undefined ? "" : ` (valid keys: ${keys.join(", ") || "none"})`;
  return [...new Set(selectIssues(error.issues).map((issue) => formatZodIssue(issue, keyHint)))].join("; ");
}
