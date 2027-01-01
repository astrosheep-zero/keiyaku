import { KeiyakuError } from "../errors.js";
import { isMap, parseDocument, stringify } from "yaml";
import { z } from "zod";
import { canonicalDebtId, canonicalDebtNeedId, type DebtId, type DebtNeedId } from "./identity.js";

export const debtNonblankTextSchema = z.string().refine((value) => value.trim() !== "");
export const debtStateSchema = z.enum(["open", "done", "drop"]);
export type DebtPriority = 0 | 1 | 2 | 3;
// Integer bounds prove the finite priority type without a four-branch wire union.
export const debtPrioritySchema = z.number().int().min(0).max(3) as z.ZodType<DebtPriority, DebtPriority>;
export type DebtState = z.infer<typeof debtStateSchema>;

export function debtLifecycle(state: DebtState): "active" | "settled" {
  return state === "open" ? "active" : "settled";
}
export type DebtDocument = Readonly<{
  id: DebtId;
  title: string;
  state: DebtState;
  priority: DebtPriority;
  needs: readonly DebtNeedId[];
  note: string;
  createdAt: string;
  updatedAt: string;
  body: string;
}>;
export type DebtCreationDocument = Omit<DebtDocument, "id" | "createdAt" | "updatedAt">;

declare module "../errors.js" {
  interface KeiyakuError {
    readonly coordinate?: DebtId;
  }
  interface KeiyakuErrorOptions extends Pick<KeiyakuError, "coordinate"> {}
}

export function debtAuthorityCorruptionError(
  message: string,
  options?: ErrorOptions & { coordinate?: DebtId },
): KeiyakuError {
  return new KeiyakuError("authority-corruption", message, { ...options, code: "debt-authority-corruption" });
}

const STATES = new Set<DebtState>(["open", "done", "drop"]);
const REQUIRED_STORED_KEYS = ["id", "title", "state", "priority", "needs", "note", "createdAt", "updatedAt"] as const;
const CREATION_KEYS: readonly string[] = ["title", "priority", "needs"];

function frontMatter(
  markdown: string,
  fail: (message: string, cause?: unknown) => never,
): Readonly<{ value: Record<string, unknown>; body: string }> {
  const open = /^---\r?\n/u.exec(markdown);
  if (open === null) fail("debt document must begin with YAML front matter");
  const rest = markdown.slice(open[0].length);
  const close = /(?:^|\r?\n)---(?:\r?\n|$)/u.exec(rest);
  if (close === null) fail("debt document front matter is not closed");
  const source = rest.slice(0, close.index);
  const parsed = parseDocument(source, { merge: false, prettyErrors: false, strict: true, uniqueKeys: true });
  if (parsed.errors.length > 0 || parsed.warnings.length > 0 || !isMap(parsed.contents)) {
    fail("debt front matter must be one strict YAML mapping", parsed.errors[0]);
  }
  const value = parsed.toJS({ maxAliasCount: 0 }) as unknown;
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("debt front matter must be a mapping");
  return { value: value as Record<string, unknown>, body: rest.slice(close.index + close[0].length) };
}

function requireKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  fail: (message: string) => never,
): void {
  for (const key of required) if (!Object.hasOwn(value, key)) fail(`debt front matter is missing ${key}`);
}
function title(value: unknown, fail: (message: string) => never): string {
  if (typeof value !== "string" || value.trim().length === 0) fail("debt title must be a nonblank string");
  return value;
}
function priority(value: unknown, fail: (message: string) => never): DebtPriority {
  if (!Number.isInteger(value) || typeof value !== "number" || value < 0 || value > 3)
    fail("debt priority must be 0, 1, 2, or 3");
  return value as DebtPriority;
}
function state(value: unknown, fail: (message: string) => never): DebtState {
  if (typeof value !== "string" || !STATES.has(value as DebtState)) fail(`debt state is invalid: ${String(value)}`);
  return value as DebtState;
}
function timestamp(value: unknown, field: string, fail: (message: string) => never): string {
  const milliseconds = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (typeof value !== "string" || !Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== value)
    fail(`${field} must be a canonical UTC ISO timestamp`);
  return value;
}
function debtId(value: unknown, field: string, fail: (message: string) => never): DebtId {
  if (typeof value !== "string") fail(`${field} must be a DebtId`);
  try {
    return canonicalDebtId(value);
  } catch {
    return fail(`${field} must be a canonical DebtId`);
  }
}
function needs(value: unknown, fail: (message: string) => never): readonly DebtNeedId[] {
  if (!Array.isArray(value)) fail("needs must be an array");
  const ids = value.map((item) => {
    if (typeof item !== "string") fail("needs must contain Debt or Contract IDs");
    try {
      return canonicalDebtNeedId(item);
    } catch {
      return fail("needs must contain canonical Debt or Contract IDs");
    }
  });
  if (new Set(ids).size !== ids.length) fail("needs must not contain duplicates");
  return ids;
}
function fields(
  value: Record<string, unknown>,
  body: string,
  fail: (message: string) => never,
): Omit<DebtCreationDocument, "state"> {
  return {
    title: title(value.title, fail),
    priority: priority(value.priority, fail),
    needs: needs(value.needs, fail),
    note: typeof value.note === "string" ? value.note : fail("note must be a string"),
    body,
  };
}

export function parseDebtDocument(bytes: Uint8Array, coordinate: DebtId): DebtDocument {
  const fail = (message: string, cause?: unknown): never => {
    throw debtAuthorityCorruptionError(message, { coordinate, ...(cause === undefined ? {} : { cause }) });
  };
  const { value, body } = frontMatter(Buffer.from(bytes).toString("utf8"), fail);
  requireKeys(value, REQUIRED_STORED_KEYS, fail);
  const id = debtId(value.id, "id", fail);
  if (id !== coordinate) fail(`debt document ID ${id} does not match its authority path`);
  const createdAt = timestamp(value.createdAt, "createdAt", fail),
    updatedAt = timestamp(value.updatedAt, "updatedAt", fail);
  if (Date.parse(updatedAt) < Date.parse(createdAt)) fail("updatedAt must not precede createdAt");
  return {
    id,
    state: state(value.state, fail),
    createdAt,
    updatedAt,
    ...fields(value, body, fail),
  };
}

function headingCreationDocument(markdown: string, fail: (message: string) => never): DebtCreationDocument {
  const match = /^\s*#[ \t]+([^\r\n]+)(?:\r?\n|$)/u.exec(markdown);
  if (match === null) fail("debt document must begin with YAML front matter or an H1 '# <title>' heading");
  const heading = match[1]!.trim();
  if (heading.length === 0) fail("debt title must be a nonblank string");
  const body = markdown.slice(match[0].length).replace(/^(?:\r?\n)+/u, "");
  return { state: "open", title: heading, priority: 2, needs: [], note: "", body };
}

export function parseDebtCreationDocument(markdown: string): DebtCreationDocument {
  const fail = (message: string): never => {
    throw new KeiyakuError("invalid-input", message);
  };
  if (!/^---\r?\n/u.test(markdown)) return headingCreationDocument(markdown, fail);
  const { value, body } = frontMatter(markdown, fail);
  for (const key of Object.keys(value)) if (!CREATION_KEYS.includes(key)) fail(`unknown debt front matter key: ${key}`);
  requireKeys(value, ["title"], fail);
  const complete = { state: "open", priority: 2, needs: [], note: "", ...value };
  return { state: state(complete.state, fail), ...fields(complete, body, fail) };
}

export function serializeDebtDocument(document: DebtDocument): Uint8Array {
  const value = {
    id: document.id,
    title: document.title,
    state: document.state,
    priority: document.priority,
    needs: [...document.needs],
    note: document.note,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
  };
  return Buffer.from(`---\n${stringify(value, { lineWidth: 0 })}---\n${document.body}`);
}
