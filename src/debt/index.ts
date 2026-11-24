import { KeiyakuError } from "../errors.js";
import { lifecycleSelection, type LifecycleSelection } from "../bounded-list.js";
import { z } from "zod";
import {
  debtSummarySchema,
  debtDispositionSchema,
  diagnoseBoard,
  projectDebtDetail,
  type BlockedDebtRow,
  type DebtDetail,
  type DebtDoctorIssue,
  type DebtRef,
  type DebtSummary,
  type ReadyDebtRow,
} from "./board.js";
import {
  nonEmptyDebtValues,
  debtMutationNormalResultSchema,
  type DebtWarning,
  type DebtRefusal,
  type DebtRetry,
  type DebtReadPage,
  type DebtMutationResult,
  type DebtUpdateResult,
  type DebtChange,
} from "./operation-types.js";
import type { WorldRoot } from "../world.js";
import { DebtAuthorityCorruptionError, type DebtPriority, type DebtState } from "./document.js";
import type { DebtId } from "./identity.js";
import {
  addDebt,
  addDebtDocument,
  blockedDebts,
  listDebts,
  readDebtDetail,
  readyDebts,
  updateDebt,
  type AddDebtDocumentInput,
  type AddDebtInput,
  type UpdateDebtInput,
} from "./operations.js";
import { boundedListLimit } from "../bounded-list.js";
import { readBoard } from "./store.js";
import { addDocumentInput, addInput, fields, debtId as id, updateInput } from "./input.js";

export type DebtAbsent = Readonly<{ kind: "absent" }>;
export type DebtReadResult = Readonly<{ kind: "present" } & DebtDetail> | Readonly<{ kind: "missing" }>;
export type DebtShowItem =
  | Readonly<{ kind: "found"; id: DebtId } & DebtDetail>
  | Readonly<{ kind: "missing"; id: DebtId }>;
export type DebtShowNormalResult = Readonly<{
  kind: "debt-complete";
  items: readonly Extract<DebtShowItem, { kind: "found" }>[];
}>;
export type DebtShowResult =
  | DebtShowNormalResult
  | Readonly<{ kind: "debt-partial"; items: readonly DebtShowItem[] }>
  | Readonly<{ kind: "debt-missing"; items: readonly Extract<DebtShowItem, { kind: "missing" }>[] }>;
export type DebtDoctorReport = Readonly<{ kind: "present"; issues?: readonly DebtDoctorIssue[] }>;
export const debtListSchema = z
  .strictObject({
    kind: z.literal("debt-catalogue"),
    rows: z.array(debtSummarySchema).readonly(),
    more: z.literal(true).exactOptional(),
  })
  .readonly();
export const debtCatalogueSchema = z.union([
  debtListSchema,
  z.strictObject({ kind: z.literal("debt-catalogue"), absent: z.literal(true) }).readonly(),
]);
export type DebtCatalogue = z.output<typeof debtCatalogueSchema>;
export type DebtList = z.output<typeof debtListSchema>;
export type DebtReadyList = DebtReadPage<ReadyDebtRow>;
export type BlockedDebtList = DebtReadPage<BlockedDebtRow>;
export { debtMutationNormalResultSchema, debtSummarySchema, debtDispositionSchema };
export type {
  AddDebtDocumentInput,
  AddDebtInput,
  BlockedDebtRow,
  DebtChange,
  DebtDetail,
  DebtDoctorIssue,
  DebtId,
  DebtMutationResult,
  DebtPriority,
  DebtReadPage,
  DebtRef,
  DebtRefusal,
  DebtRetry,
  DebtState,
  DebtSummary,
  ReadyDebtRow,
  DebtUpdateResult,
  DebtWarning,
  UpdateDebtInput,
};
export { DebtAuthorityCorruptionError };
export { observeRecentDebtStatus, type RecentDebtSummary } from "./catalog.js";
export { boundedListLimit as debtRowViewLimit } from "../bounded-list.js";

class DebtHandle {
  constructor(
    readonly id: DebtId,
    private readonly world: WorldRoot,
  ) {}
  async read(): Promise<DebtReadResult> {
    const debt = await readDebtDetail(this.world, this.id);
    return debt === null ? { kind: "missing" } : { kind: "present", ...debt };
  }
  update(input: UpdateDebtInput): Promise<DebtUpdateResult> {
    return updateDebt(this.world, this.id, updateInput(input));
  }
}
export type Debt = DebtHandle;

class DebtsHandle {
  readonly root: WorldRoot;
  constructor(private readonly world: WorldRoot) {
    this.root = world;
  }
  debt(input: Readonly<{ id: string }>): Debt {
    const v = fields(input, ["id"], "debt input");
    return new DebtHandle(id(v.id), this.world);
  }
  add(input: AddDebtInput): Promise<DebtMutationResult> {
    return addDebt(this.world, addInput(input));
  }
  addDocument(input: AddDebtDocumentInput): Promise<DebtMutationResult> {
    return addDebtDocument(this.world, addDocumentInput(input));
  }
  async list(input: Readonly<{ selection?: LifecycleSelection; limit?: number }> = {}): Promise<DebtList> {
    const v = fields(input, ["selection", "limit"], "list input");
    const selection = lifecycleSelection(v.selection);
    return {
      ...(await listDebts(this.world, selection, boundedListLimit(v.limit))),
      kind: "debt-catalogue",
    };
  }
  async ready(input: Readonly<{ limit?: number }> = {}): Promise<DebtReadyList> {
    const v = fields(input, ["limit"], "ready input");
    return readyDebts(this.world, boundedListLimit(v.limit));
  }
  async blocked(input: Readonly<{ limit?: number }> = {}): Promise<BlockedDebtList> {
    const v = fields(input, ["limit"], "blocked input");
    return blockedDebts(this.world, boundedListLimit(v.limit));
  }
  async read(input: Readonly<{ ids: readonly string[] }>): Promise<DebtShowResult> {
    const v = fields(input, ["ids"], "read input");
    if (!Array.isArray(v.ids) || v.ids.length === 0)
      throw new KeiyakuError("invalid-input", "ids requires at least one DebtId");
    const ids = v.ids.map(id);
    const board = (await readBoard(this.world)).board;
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
    const issues = nonEmptyDebtValues(diagnoseBoard((await readBoard(this.world)).board));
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
