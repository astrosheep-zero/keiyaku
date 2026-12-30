import { z } from "zod";

/** One copyable history address: a positive safe integer written canonically as a decimal string. */
export const canonicalDecimalSchema = z
  .string()
  .regex(/^[1-9][0-9]*$/u)
  .refine((value) => Number.isSafeInteger(Number(value)), {
    message: "must be a positive safe integer written canonically as a decimal string",
  });

const historySequence = z.number().int().positive().safe();
const historyLimit = historySequence.max(5_000).exactOptional().describe("Default 12.");

/** The page leaves both history families accept: before/limit, then since/limit. */
export const historyPageSchemas = [
  z.strictObject({
    before: historySequence.exactOptional().describe("Before seq; omit for latest."),
    limit: historyLimit,
  }),
  z.strictObject({
    since: historySequence.describe("After seq."),
    limit: historyLimit,
  }),
] as const;

/** One family's requested timeline window; cursors are strictly exclusive. */
export type HistoryCursor = Readonly<{ before?: number; since?: number; limit?: number }>;

/** Both families default to the latest twelve timeline entries. */
const DEFAULT_HISTORY_LIMIT = 12;

/**
 * Select one page of native-sequence-ordered rows. A `before` or omitted cursor
 * takes the most recent eligible rows, `since` the earliest newer ones, and
 * every answer stays in ascending native sequence order.
 */
export function selectHistoryPage<Row>(
  rows: readonly Row[],
  sequence: (row: Row) => number,
  cursor: HistoryCursor,
): Readonly<{ rows: readonly Row[]; omitted: number }> {
  const eligible = rows.filter((row) =>
    cursor.before !== undefined
      ? sequence(row) < cursor.before
      : cursor.since !== undefined
        ? sequence(row) > cursor.since
        : true,
  );
  const limit = cursor.limit ?? DEFAULT_HISTORY_LIMIT;
  const selected = cursor.since !== undefined ? eligible.slice(0, limit) : eligible.slice(-limit);
  return { rows: selected, omitted: Math.max(0, eligible.length - selected.length) };
}

export type LineDiffStat = Readonly<{ insertions: number; deletions: number }>;
type DiffOp = Readonly<{ kind: " " | "-" | "+"; line: string }>;

const MAX_LCS_CELLS = 2_000_000;

function splitDiffLines(text: string): readonly string[] {
  if (text.length === 0) return [];
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  return trimmed.split("\n");
}

function lcsMiddleOps(midLeft: readonly string[], midRight: readonly string[]): readonly DiffOp[] {
  const m = midLeft.length;
  const n = midRight.length;
  if (m === 0) return midRight.map((line) => ({ kind: "+", line }));
  if (n === 0) return midLeft.map((line) => ({ kind: "-", line }));
  if (m * n > MAX_LCS_CELLS) {
    return [
      ...midLeft.map((line) => ({ kind: "-" as const, line })),
      ...midRight.map((line) => ({ kind: "+" as const, line })),
    ];
  }
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i * stride + j] =
        midLeft[i] === midRight[j]
          ? dp[(i + 1) * stride + (j + 1)]! + 1
          : Math.max(dp[(i + 1) * stride + j]!, dp[i * stride + (j + 1)]!);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midLeft[i] === midRight[j]) {
      ops.push({ kind: " ", line: midLeft[i]! });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
      ops.push({ kind: "-", line: midLeft[i]! });
      i += 1;
    } else {
      ops.push({ kind: "+", line: midRight[j]! });
      j += 1;
    }
  }
  while (i < m) ops.push({ kind: "-", line: midLeft[i++]! });
  while (j < n) ops.push({ kind: "+", line: midRight[j++]! });
  return ops;
}

function computeLineOps(before: string, after: string): readonly DiffOp[] {
  if (before === after) return splitDiffLines(before).map((line) => ({ kind: " ", line }));
  const left = splitDiffLines(before);
  const right = splitDiffLines(after);
  let prefix = 0;
  const maxPrefix = Math.min(left.length, right.length);
  while (prefix < maxPrefix && left[prefix] === right[prefix]) prefix += 1;
  let suffix = 0;
  const maxSuffix = Math.min(left.length - prefix, right.length - prefix);
  while (suffix < maxSuffix && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix += 1;

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ kind: " ", line: left[i]! });
  ops.push(...lcsMiddleOps(left.slice(prefix, left.length - suffix), right.slice(prefix, right.length - suffix)));
  for (let i = left.length - suffix; i < left.length; i += 1) ops.push({ kind: " ", line: left[i]! });
  return ops;
}

export function lineDiffStat(before: string, after: string): LineDiffStat {
  if (before === after) return { insertions: 0, deletions: 0 };
  let insertions = 0;
  let deletions = 0;
  for (const op of computeLineOps(before, after)) {
    if (op.kind === "+") insertions += 1;
    else if (op.kind === "-") deletions += 1;
  }
  return { insertions, deletions };
}

/** Produce compact unified diff hunks between two historical document snapshots. */
export function unifiedLineDiff(before: string, after: string, context = 2): readonly string[] {
  if (before === after) return [];
  const ops = computeLineOps(before, after);
  const changedIndices: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.kind !== " ") changedIndices.push(i);
  }
  if (changedIndices.length === 0) return [];

  const ranges: { start: number; end: number }[] = [];
  for (const index of changedIndices) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length - 1, index + context);
    const last = ranges.at(-1);
    if (last !== undefined && start <= last.end + 1) last.end = end;
    else ranges.push({ start, end });
  }

  const lines: string[] = [];
  let leftCursor = 1;
  let rightCursor = 1;
  let opIndex = 0;

  for (const range of ranges) {
    while (opIndex < range.start) {
      const op = ops[opIndex++]!;
      if (op.kind !== "+") leftCursor += 1;
      if (op.kind !== "-") rightCursor += 1;
    }
    const oldStart = leftCursor;
    const newStart = rightCursor;
    let oldCount = 0;
    let newCount = 0;
    const hunkLines: string[] = [];
    while (opIndex <= range.end) {
      const op = ops[opIndex++]!;
      if (op.kind !== "+") {
        leftCursor += 1;
        oldCount += 1;
      }
      if (op.kind !== "-") {
        rightCursor += 1;
        newCount += 1;
      }
      hunkLines.push(`${op.kind}${op.line}`);
    }
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...hunkLines);
  }
  return lines;
}
