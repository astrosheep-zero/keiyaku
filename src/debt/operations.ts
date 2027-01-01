import { KeiyakuError } from "../errors.js";
import { SqliteTransactionLockError } from "../coordination/sqlite-transaction-lock.js";
import {
  projectDebtDetail,
  relationProblem,
  projectRows,
  type DebtBoard,
  type DebtDetail,
  type DebtSummary,
} from "./board.js";
import {
  parseDebtCreationDocument,
  serializeDebtDocument,
  type DebtCreationDocument,
  type DebtDocument,
} from "./document.js";
import { allocateLocalId, deriveLocalStem, type DebtId } from "./identity.js";
import { nukeDebtAuthority, readBoard, readDebtDocument, replaceAuthority, withDebtLocks } from "./store.js";
import type { WorldRoot } from "../world.js";
import { boundedListLimit, projectBoundedList, type LifecycleSelection } from "../bounded-list.js";
export type {
  AddDebtDocumentInput,
  AddDebtInput,
  DebtBodyEdit,
  DebtMutationResult,
  DebtRefusal,
  DebtRetry,
  DebtUpdateResult,
  SettledDebtResult,
  UpdateDebtInput,
} from "./operation-types.js";
import { nonEmptyDebtValues } from "./operation-types.js";
import type {
  AddDebtDocumentInput,
  AddDebtInput,
  DebtBodyEdit,
  DebtChange,
  DebtMutationResult,
  DebtRetry,
  DebtUpdateResult,
  SettledDebtResult,
  UpdateDebtInput,
} from "./operation-types.js";

export async function nukeDebt(
  world: WorldRoot,
  options?: Readonly<{ timeoutMs?: number; onRemoved?(count: number): void }>,
): Promise<number> {
  const result = await nukeDebtAuthority(world, options);
  if (result === "busy") throw new SqliteTransactionLockError("Debt reset lock contention", "timeout");
  return result;
}

function retry(reason: DebtRetry) {
  return { kind: "retry" as const, reason };
}
function currentTimestamp(): string {
  return new Date().toISOString();
}

function addDocument(base: DebtCreationDocument, board: DebtBoard, at: string): DebtDocument {
  const localId = allocateLocalId(
    deriveLocalStem(base.title),
    new Set([...board.debts.keys()].map((id) => id.slice(5))),
  );
  return {
    ...base,
    id: `debt/${localId}`,
    createdAt: at,
    updatedAt: at,
  };
}
function boardWith(board: DebtBoard, document: DebtDocument): DebtBoard {
  const debts = new Map(board.debts);
  debts.set(document.id, document);
  return { debts };
}
export async function create(
  world: WorldRoot,
  base: DebtCreationDocument,
  signal?: AbortSignal,
): Promise<DebtMutationResult> {
  const result = await withDebtLocks(
    { world, allocation: true, ids: [], ...(signal === undefined ? {} : { signal }) },
    async () => {
      const snapshot = await readBoard(world),
        next = addDocument(base, snapshot.board, currentTimestamp());
      const problem = relationProblem(boardWith(snapshot.board, next), null, next);
      if (problem !== null) return { kind: "refused", reason: "invalid-graph", diagnostic: problem } as const;
      const replaced = await replaceAuthority({
        world,
        id: next.id,
        expected: null,
        next: serializeDebtDocument(next),
      });
      return replaced === "replaced" ? ({ kind: "accepted", id: next.id } as const) : retry("concurrent-modification");
    },
  );
  return result === "busy" ? retry("busy") : result;
}

export async function addDebt(world: WorldRoot, input: AddDebtInput): Promise<DebtMutationResult> {
  return create(
    world,
    {
      title: input.title,
      body: input.body ?? "",
      note: "",
      state: "open",
      priority: input.priority ?? 2,
      needs: input.needs ?? [],
    },
    input.signal,
  );
}
export async function addDebtDocument(world: WorldRoot, input: AddDebtDocumentInput): Promise<DebtMutationResult> {
  return create(world, parseDebtCreationDocument(input.markdown), input.signal);
}

function applyBodyEdits(current: string, edits: readonly DebtBodyEdit[]): string {
  let body = current;
  for (const [index, edit] of edits.entries()) {
    const label = edits.length === 1 ? "debt edit" : `debt edit #${index + 1}`;
    if (edit.oldText.length === 0) throw new KeiyakuError("invalid-input", `${label} oldText must be nonempty`);
    if (edit.oldText === edit.newText)
      throw new KeiyakuError("invalid-input", `${label} oldText and newText are identical`);
    const match = body.indexOf(edit.oldText);
    if (match === -1)
      throw new KeiyakuError(
        "invalid-input",
        `${label} oldText did not match the current Debt body (use show to inspect current text)`,
      );
    if (body.indexOf(edit.oldText, match + 1) !== -1)
      throw new KeiyakuError(
        "invalid-input",
        `${label} oldText matched multiple times; include more surrounding context`,
      );
    body = `${body.slice(0, match)}${edit.newText}${body.slice(match + edit.oldText.length)}`;
  }
  if (body === current) throw new KeiyakuError("invalid-input", "debt edits produced no change");
  return body;
}

function updateDocument(current: DebtDocument, input: UpdateDebtInput): DebtDocument {
  const body = input.edits === undefined ? input.body : applyBodyEdits(current.body, input.edits);
  return {
    ...current,
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(body === undefined ? {} : { body }),
    ...(input.note === undefined ? {} : { note: input.note }),
    ...(input.state === undefined ? {} : { state: input.state }),
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    ...(input.needs === undefined ? {} : { needs: input.needs }),
  };
}

function updateFieldChanges(current: DebtDocument, next: DebtDocument): readonly DebtChange[] {
  const changes: DebtChange[] = [];
  for (const field of ["title", "body", "note", "state", "priority", "needs"] as const) {
    const before = current[field];
    const after = next[field];
    if (Array.isArray(before) && Array.isArray(after) ? before.join("\0") === after.join("\0") : before === after)
      continue;
    changes.push(field);
  }
  return changes;
}

type DebtWrite<Result> = Result | Readonly<{ next: DebtDocument; result: Result }>;

async function writeAddressedDebt<Result extends DebtUpdateResult | SettledDebtResult>(
  world: WorldRoot,
  id: DebtId,
  signal: AbortSignal | undefined,
  decide: (current: DebtDocument, board: DebtBoard) => DebtWrite<Result>,
) {
  const result = await withDebtLocks(
    { world, allocation: false, ids: [id], ...(signal === undefined ? {} : { signal }) },
    async () => {
      const snapshot = await readBoard(world);
      const current = snapshot.board.debts.get(id);
      if (current === undefined) return { kind: "refused", reason: "debt-missing" } as const;
      const plan = decide(current, snapshot.board);
      if (!("next" in plan)) return plan;
      const now = currentTimestamp();
      const updatedAt = now > current.updatedAt ? now : new Date(Date.parse(current.updatedAt) + 1).toISOString();
      const replaced = await replaceAuthority({
        world,
        id,
        expected: snapshot.bytes.get(id)!,
        next: serializeDebtDocument({ ...plan.next, updatedAt }),
      });
      return replaced === "replaced" ? plan.result : retry("concurrent-modification");
    },
  );
  return result === "busy" ? retry("busy") : result;
}

export async function updateDebt(world: WorldRoot, id: DebtId, input: UpdateDebtInput): Promise<DebtUpdateResult> {
  return writeAddressedDebt<DebtUpdateResult>(world, id, input.signal, (current, board) => {
    const next = updateDocument(current, input);
    const problem = relationProblem(boardWith(board, next), current, next);
    if (problem !== null) return { kind: "refused", reason: "invalid-graph", diagnostic: problem };
    const changes = nonEmptyDebtValues(updateFieldChanges(current, next));
    return changes === undefined ? { kind: "accepted" } : { next, result: { kind: "accepted", changes } };
  });
}

export async function settleDebt(world: WorldRoot, id: DebtId): Promise<SettledDebtResult> {
  return writeAddressedDebt<SettledDebtResult>(world, id, undefined, (current) => {
    if (current.state === "done") return { kind: "unchanged" };
    if (current.state === "drop") {
      return { kind: "refused", reason: "invalid-lifecycle-transition", state: current.state };
    }
    return { next: { ...current, state: "done" }, result: { kind: "changed" } };
  });
}

export async function listDebts(
  world: WorldRoot,
  selection: LifecycleSelection,
  limit?: number,
  ids?: ReadonlySet<string>,
) {
  const selectedLimit = boundedListLimit(limit);
  const board = (await readBoard(world)).board;
  const { rows, hasMore } = projectBoundedList(
    projectRows(board, selection).filter((row) => ids === undefined || ids.has(row.id)),
    selectedLimit,
  );
  return { rows, ...(hasMore ? { more: true as const } : {}) };
}
export async function readDebtDetail(world: WorldRoot, id: DebtId): Promise<DebtDetail | null> {
  const debt = await readDebtDocument(world, id);
  if (debt === undefined) return null;
  const selected = new Map<DebtId, DebtDocument>([[id, debt]]);
  for (const reference of debt.needs) {
    if (selected.has(reference)) continue;
    const document = await readDebtDocument(world, reference);
    if (document !== undefined) selected.set(reference, document);
  }
  return projectDebtDetail({ debts: selected }, id);
}
export async function observeDebtBoard(world: WorldRoot): Promise<readonly DebtSummary[]> {
  return projectRows((await readBoard(world)).board, "all");
}
