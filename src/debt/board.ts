import { debtLifecycle, type DebtPriority, type DebtDocument, type DebtState } from "./document.js";
import { isContractNeedId, type DebtId, type DebtNeedId } from "./identity.js";
import type { ContractId } from "../core/facts/types.js";
import type { LifecycleSelection } from "../bounded-list.js";

export type ExternalNeedState = "active" | "accepted" | "abandoned" | "missing" | "unknown";
export type ExternalNeedStates = ReadonlyMap<ContractId, ExternalNeedState>;
export type DebtRef =
  | Readonly<{ id: DebtId; state: DebtState | "missing" }>
  | Readonly<{ id: ContractId; state: ExternalNeedState }>;
export type DebtDisposition = "ready" | "blocked" | "done" | "drop";
export type DebtSummary = Readonly<{ id: DebtId; title: string; priority: DebtPriority; disposition: DebtDisposition }>;
export type DebtDetail = Readonly<{
  title: string;
  state: DebtState;
  priority: DebtPriority;
  createdAt: string;
  updatedAt: string;
  body?: string;
  note?: string;
  needs?: readonly DebtRef[];
}>;
export type DebtBoard = Readonly<{ debts: ReadonlyMap<DebtId, DebtDocument>; external?: ExternalNeedStates }>;

export type DebtDoctorIssue =
  | Readonly<{ kind: "missing-target"; debtId: DebtId; target: DebtNeedId }>
  | Readonly<{ kind: "self-relation"; debtId: DebtId }>
  | Readonly<{ kind: "cycle"; debts: readonly DebtId[] }>;

const terminal = (state: DebtState): boolean => debtLifecycle(state) === "settled";
const sorted = <T extends { id: string }>(values: Iterable<T>): readonly T[] =>
  [...values].sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
export function debtRef(board: DebtBoard, id: DebtNeedId): DebtRef {
  if (isContractNeedId(id)) return { id, state: board.external?.get(id) ?? "unknown" };
  return { id, state: board.debts.get(id)?.state ?? "missing" };
}

function needReleased(board: DebtBoard, id: DebtNeedId): boolean {
  if (isContractNeedId(id)) return board.external?.get(id) === "accepted";
  const target = board.debts.get(id);
  return target !== undefined && terminal(target.state);
}
function hasUnresolvedNeeds(board: DebtBoard, debt: DebtDocument): boolean {
  return debt.needs.some((id) => !needReleased(board, id));
}
export function debtDisposition(board: DebtBoard, debt: DebtDocument): DebtDisposition {
  if (debt.state !== "open") return debt.state;
  return hasUnresolvedNeeds(board, debt) ? "blocked" : "ready";
}
export function projectDebtDetail(board: DebtBoard, id: DebtId): DebtDetail | null {
  const debt = board.debts.get(id);
  if (debt === undefined) return null;
  return {
    title: debt.title,
    state: debt.state,
    priority: debt.priority,
    createdAt: debt.createdAt,
    updatedAt: debt.updatedAt,
    ...(debt.body.length === 0 ? {} : { body: debt.body }),
    ...(debt.note.length === 0 ? {} : { note: debt.note }),
    ...(debt.needs.length === 0 ? {} : { needs: debt.needs.map((target) => debtRef(board, target)) }),
  };
}
export function projectDebtSummary(board: DebtBoard, debt: DebtDocument): DebtSummary {
  return {
    id: debt.id,
    title: debt.title,
    priority: debt.priority,
    disposition: debtDisposition(board, debt),
  };
}
export function selectDebts(
  board: DebtBoard,
  selection: LifecycleSelection,
  ids?: ReadonlySet<string>,
): readonly DebtDocument[] {
  return [...board.debts.values()]
    .filter((debt) => (selection === "all" || debtLifecycle(debt.state) === selection) && (ids?.has(debt.id) ?? true))
    .sort(compareDebtRows);
}

/** The established Debt row order: priority first, then canonical identity bytes. */
function compareDebtRows(left: DebtDocument, right: DebtDocument): number {
  return left.priority - right.priority || Buffer.compare(Buffer.from(left.id), Buffer.from(right.id));
}

export function addedNeeds(before: DebtDocument | null, after: DebtDocument): readonly DebtNeedId[] {
  if (before === null) return after.needs;
  if (before.needs === after.needs) return [];
  const previous = new Set(before.needs);
  return after.needs.filter((id) => !previous.has(id));
}

export function relationProblem(board: DebtBoard, id: DebtId, added: readonly DebtNeedId[]): string | null {
  for (const target of added) {
    if (target === id) return `${id} has a self needs relation`;
    const { state } = debtRef(board, target);
    if (state === "missing") return `${id} needs target does not exist: ${target}`;
    if (state === "unknown") return `${id} needs target could not be verified: ${target}`;
  }
  return null;
}

function cycleComponents(board: DebtBoard): readonly (readonly DebtId[])[] {
  const ids = sorted([...board.debts.keys()].map((id) => ({ id }))).map(({ id }) => id as DebtId);
  const edges = new Map(
    ids.map((id) => [
      id,
      board.debts
        .get(id)!
        .needs.filter((target): target is DebtId => !isContractNeedId(target) && board.debts.has(target)),
    ]),
  );
  const reverse = new Map(ids.map((id) => [id, [] as DebtId[]]));
  for (const [id, targets] of edges) for (const target of targets) reverse.get(target)!.push(id);

  const visited = new Set<DebtId>(),
    finished: DebtId[] = [];
  for (const root of ids) {
    if (visited.has(root)) continue;
    visited.add(root);
    const stack: { id: DebtId; index: number }[] = [{ id: root, index: 0 }];
    while (stack.length > 0) {
      const frame = stack.at(-1)!,
        targets = edges.get(frame.id)!;
      if (frame.index < targets.length) {
        const target = targets[frame.index++]!;
        if (!visited.has(target)) {
          visited.add(target);
          stack.push({ id: target, index: 0 });
        }
      } else {
        finished.push(frame.id);
        stack.pop();
      }
    }
  }

  const assigned = new Set<DebtId>(),
    components: DebtId[][] = [];
  for (const root of finished.reverse()) {
    if (assigned.has(root)) continue;
    const component: DebtId[] = [],
      stack = [root];
    assigned.add(root);
    while (stack.length > 0) {
      const id = stack.pop()!;
      component.push(id);
      for (const target of reverse.get(id)!)
        if (!assigned.has(target)) {
          assigned.add(target);
          stack.push(target);
        }
    }
    if (component.length > 1) components.push(sorted(component.map((id) => ({ id }))).map(({ id }) => id as DebtId));
  }
  return components.sort((left, right) => Buffer.compare(Buffer.from(left.join("\0")), Buffer.from(right.join("\0"))));
}

export function diagnoseBoard(board: DebtBoard): readonly DebtDoctorIssue[] {
  const issues: DebtDoctorIssue[] = [];
  for (const debt of sorted(board.debts.values()))
    for (const target of debt.needs) {
      if (target === debt.id) issues.push({ kind: "self-relation", debtId: debt.id });
      else if (debtRef(board, target).state === "missing")
        issues.push({ kind: "missing-target", debtId: debt.id, target });
    }
  for (const debts of cycleComponents(board)) issues.push({ kind: "cycle", debts });
  return issues;
}
