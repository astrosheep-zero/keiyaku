import { z } from "zod";

const text = z.string();
const turnHistoryIdPattern = /^turn\/[1-9][0-9]*$/u;
const isTurnHistoryId = (value: string): value is `turn/${number}` => turnHistoryIdPattern.test(value);
const turnHistoryId = text.regex(turnHistoryIdPattern).transform((value): `turn/${number}` => {
  if (!isTurnHistoryId(value)) throw new Error("invalid turn history id");
  return value;
});
const nonblank = text.refine((value) => value.trim() !== "");
const count = z.number().int().nonnegative();
const sequence = count.positive().safe();
const timestamp = text.refine((value) => Number.isFinite(Date.parse(value)));
const truncated = z.literal(true).exactOptional();
const identity = z.object({ kind: text.min(1), sequence, at: timestamp }).passthrough();
const turn = { sequence, at: timestamp, turnSequence: count };
const diffstat = z.strictObject({ added: count.safe(), removed: count.safe() });
const change = z.strictObject({
  op: z.enum(["add", "update", "delete", "unspecified"]), path: text,
  diffstat: diffstat.exactOptional(), patch: text.exactOptional(), content: text.exactOptional(),
  oldText: text.exactOptional(), newText: text.exactOptional(),
});
const call = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("run"), command: text }),
  z.strictObject({ kind: z.literal("read"), path: text, offset: count.exactOptional(), limit: count.exactOptional() }),
  z.strictObject({ kind: z.literal("search"), query: text, scope: z.enum(["content", "files", "web"]).exactOptional(),
    path: text.exactOptional(), glob: text.exactOptional() }),
  z.strictObject({ kind: z.literal("fetch"), url: text, prompt: text.exactOptional() }),
  z.strictObject({ kind: z.literal("fileChange"), changes: z.array(change) }),
  z.strictObject({ kind: z.literal("other"), input: z.json().exactOptional() }),
]);
const result = z.strictObject({ status: z.enum(["ok", "error"]), message: text.exactOptional(),
  output: text.exactOptional(), exitCode: z.number().int().safe().exactOptional() });
const outcome = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("answered"), answer: text }),
  z.strictObject({ kind: z.literal("failed"), diagnostic: text }),
  z.strictObject({ kind: z.literal("canceled") }),
]);
const supportedRow = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("turn"), sequence, at: timestamp, bodySequence: count }),
  z.strictObject({ kind: z.literal("surveillance"), sequence, at: timestamp, owner: text, off: z.boolean() }),
  z.strictObject({ kind: z.literal("report"), ...turn, bodySequence: sequence, turnSequence: sequence, text: nonblank }),
  z.strictObject({ kind: z.literal("said"), ...turn, text, truncated }),
  z.strictObject({ kind: z.literal("thought"), ...turn, text, truncated }),
  z.strictObject({ kind: z.literal("note"), ...turn, text, truncated }),
  z.strictObject({ kind: z.literal("tell"), sequence, at: timestamp, tellId: nonblank, text,
    state: z.enum(["pending", "told"]), deliveries: z.array(z.strictObject({
      deliveredAt: timestamp, route: z.enum(["launch", "live"]), turnSequence: count,
    })) }),
  z.strictObject({ kind: z.literal("tool"), ...turn, name: nonblank, toolId: text, call,
    mcp: z.strictObject({ server: nonblank, tool: nonblank }).exactOptional(),
    phase: z.enum(["started", "completed"]), result: result.exactOptional(), truncated }),
  z.strictObject({ kind: z.literal("permission"), ...turn, requests: z.array(z.strictObject({
    id: text, action: text, resources: z.array(text), tool: text.exactOptional(),
  })), truncated }),
  z.strictObject({ kind: z.literal("outcome"), ...turn, outcome }),
]);

// Validate identity before isolating an unsupported row. Never retain its payload.
const row = identity.transform((value) => {
  const decoded = supportedRow.safeParse(value);
  if (decoded.success) return decoded.data;
  return { kind: "adapter-diagnostic" as const, sequence: value.sequence, at: value.at,
    recordKind: value.kind.slice(0, 80).replace(/[^a-zA-Z0-9_.-]/gu, "?") };
});
export const historySchema = z.strictObject({
  lostTurns: z.array(z.strictObject({ turnSequence: sequence, reason: z.enum(["untidy", "hung", "stranded"]) })).exactOptional(),
  rows: z.array(row), omitted: z.number(), hasEarlier: z.boolean(), hasLater: z.boolean(),
  historyLost: z.boolean(), lowestRetained: z.number().nullable(), highest: z.number().nullable(),
});

const subject = {
  akumaId: text.regex(/^aku\/[^/\s]+\/[0-9a-f]{8}$/u),
  tellId: text,
  turn: turnHistoryId.exactOptional(),
  warnings: z.array(text).nonempty().readonly().exactOptional(),
  outcome: z.strictObject({ turn: turnHistoryId, at: timestamp, state: z.enum(["done", "failed", "canceled"]),
    answer: text.exactOptional(), reason: text.exactOptional() }).exactOptional(),
};
// Paseo refuses any import, even type-only, that resolves into the package
// containing this plugin; tests pin core Tell results to this schema.
export const tellSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("told"), ...subject, observation: z.enum(["unanswered", "deadline"]).exactOptional() }),
  z.strictObject({ kind: z.literal("failed"), ...subject, undelivered: z.literal(true).exactOptional(),
    errors: z.tuple([text], text).readonly() }),
]);
export type TellAdmission = z.output<typeof tellSchema>;
export type History = z.output<typeof historySchema>;
export type Row = History["rows"][number];
