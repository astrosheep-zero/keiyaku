import { KeiyakuError } from "../errors.js";
import { lifecycleSelection, type LifecycleSelection } from "../bounded-list.js";
import { boundedListLimit } from "../bounded-list.js";
import { z } from "zod";
import {
  debtSummarySchema,
  debtDispositionSchema,
  diagnoseBoard,
  projectDebtDetail,
  type DebtDetail,
  type DebtDoctorIssue,
  type DebtRef,
  type DebtSummary,
} from "./board.js";
import {
  nonEmptyDebtValues,
  debtMutationNormalResultSchema,
  type DebtWarning,
  type DebtRefusal,
  type DebtRetry,
  type DebtMutationResult,
  type DebtUpdateResult,
  type DebtChange,
} from "./operation-types.js";
import type { WorldRoot } from "../world.js";
import { type DebtPriority, type DebtState } from "./document.js";
import type { DebtId } from "./identity.js";
import {
  addDebt,
  addDebtDocument,
  listDebts,
  readDebtDetail,
  updateDebt,
  type AddDebtDocumentInput,
  type AddDebtInput,
  type DebtBodyEdit,
  type UpdateDebtInput,
} from "./operations.js";
import { readBoard } from "./store.js";
import { addDocumentInput, addInput, fields, debtId as id, updateInput } from "./input.js";

export type DebtAbsent = Readonly<{ kind: "absent" }>;
export type DebtReadResult =
  | Readonly<{ kind: "present"; id: DebtId } & DebtDetail>
  | Readonly<{ kind: "missing"; id: DebtId }>;
export type DebtShowItem =
  | Readonly<{ kind: "found"; id: DebtId } & DebtDetail>
  | Readonly<{ kind: "missing"; id: DebtId }>;
export type DebtShowNormalResult = Readonly<{
  kind: "debt-complete";
  items: readonly Extract<DebtShowItem, { kind: "found" }>[];
}>;
export type DebtBatchResult =
  | DebtShowNormalResult
  | Readonly<{ kind: "debt-partial"; items: readonly DebtShowItem[] }>
  | Readonly<{ kind: "debt-missing"; items: readonly Extract<DebtShowItem, { kind: "missing" }>[] }>;
export type DebtShowResult = DebtReadResult;
export type DebtDoctorReport = Readonly<{ kind: "present"; issues?: readonly DebtDoctorIssue[] }>;
export const debtListSchema = z
  .strictObject({
    kind: z.literal("debt-catalogue"),
    rows: z.array(debtSummarySchema).readonly(),
    more: z.literal(true).exactOptional(),
  })
  .readonly();
export type DebtCatalogue = z.output<typeof debtListSchema> | Readonly<{ kind: "debt-catalogue"; absent: true }>;
export type DebtList = z.output<typeof debtListSchema>;
export { debtMutationNormalResultSchema, debtSummarySchema, debtDispositionSchema };
export type {
  AddDebtDocumentInput,
  AddDebtInput,
  DebtBodyEdit,
  DebtChange,
  DebtDetail,
  DebtDoctorIssue,
  DebtId,
  DebtMutationResult,
  DebtPriority,
  DebtRef,
  DebtRefusal,
  DebtRetry,
  DebtState,
  DebtSummary,
  DebtUpdateResult,
  DebtWarning,
  UpdateDebtInput,
};
export { observeRecentDebtStatus, type RecentDebtSummary } from "./catalog.js";
export { boundedListLimit as debtRowViewLimit } from "../bounded-list.js";

class DebtHandle {
  readonly #world: WorldRoot;
  constructor(
    readonly id: DebtId,
    world: WorldRoot,
  ) {
    this.#world = world;
  }
  async read(): Promise<DebtReadResult> {
    const debt = await readDebtDetail(this.#world, this.id);
    return debt === null ? { kind: "missing", id: this.id } : { kind: "present", id: this.id, ...debt };
  }
  update(input: UpdateDebtInput): Promise<DebtUpdateResult> {
    return updateDebt(this.#world, this.id, updateInput(input));
  }
}
export type Debt = DebtHandle;

class DebtsHandle {
  readonly root: WorldRoot;
  readonly #world: WorldRoot;
  constructor(world: WorldRoot) {
    this.root = world;
    this.#world = world;
  }
  debt(value: string): Debt {
    return new DebtHandle(id(value), this.#world);
  }
  add(input: AddDebtInput): Promise<DebtMutationResult> {
    return addDebt(this.#world, addInput(input));
  }
  addDocument(input: AddDebtDocumentInput): Promise<DebtMutationResult> {
    return addDebtDocument(this.#world, addDocumentInput(input));
  }
  async list(input: Readonly<{ selection?: LifecycleSelection; limit?: number }> = {}): Promise<DebtList> {
    const v = fields(input, ["selection", "limit"], "list input");
    const selection = lifecycleSelection(v.selection);
    return {
      ...(await listDebts(this.#world, selection, boundedListLimit(v.limit))),
      kind: "debt-catalogue",
    };
  }
  async read(input: Readonly<{ ids: readonly string[] }>): Promise<DebtBatchResult> {
    const v = fields(input, ["ids"], "read input");
    if (!Array.isArray(v.ids) || v.ids.length === 0)
      throw new KeiyakuError("invalid-input", "ids requires at least one DebtId");
    const ids = v.ids.map(id);
    const board = (await readBoard(this.#world)).board;
    const items = ids.map((id): DebtShowItem => {
      const detail = projectDebtDetail(board, id);
      return detail === null ? { kind: "missing", id } : { kind: "found", id, ...detail };
    });
    const found = items.filter((item) => item.kind === "found");
    const missing = items.filter((item) => item.kind === "missing");
    return missing.length === 0
      ? { kind: "debt-complete", items: found }
      : found.length === 0
        ? { kind: "debt-missing", items: missing }
        : { kind: "debt-partial", items };
  }
  async doctor(): Promise<DebtDoctorReport> {
    const issues = nonEmptyDebtValues(diagnoseBoard((await readBoard(this.#world)).board));
    return { kind: "present", ...(issues === undefined ? {} : { issues }) };
  }
}
export type Debts = DebtsHandle;

export const Debts = Object.freeze({
  of(world: WorldRoot): Debts {
    if (typeof world !== "string") throw new KeiyakuError("invalid-input", "Debts.of world must be a WorldRoot");
    return new DebtsHandle(world);
  },
});
