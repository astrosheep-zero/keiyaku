/** @architectureCompositionRoot */
import {
  Debts,
  debtRowViewLimit,
  type AddDebtInput,
  type AddDebtDocumentInput,
  type UpdateDebtInput,
  type DebtAbsent,
  type DebtShowResult,
} from "../debt/index.js";
import { addDebt, create, listDebts } from "../debt/operations.js";
import { addInput, addDocumentInput, record, debtId, updateInput } from "../debt/input.js";
import { parseDebtCreationDocument } from "../debt/document.js";
import { attemptAttributionWrite, recordAction, fleetEntities } from "../attribution/index.js";
import type { AkumaCaller } from "../akuma/caller.js";
import type { WorldRoot } from "../world.js";
import { bestEffortProvenance } from "./keiyaku-identity.js";
import { invocationCoordinates } from "./keiyaku-coordinates.js";
import type { KeiyakuFor } from "./keiyaku.js";
import type { LifecycleSelection } from "../bounded-list.js";

type DebtListInvocation = Readonly<{
  selection?: LifecycleSelection;
  limit?: number;
}>;
export type DebtUpdateInvocation = UpdateDebtInput & Readonly<{ debt: string }>;

const coordinates = (at: KeiyakuFor) => invocationCoordinates({ ...at, use: "none" });
const absent: DebtAbsent = { kind: "absent" };

async function recordDebtAction(
  at: KeiyakuFor,
  world: WorldRoot,
  entityId: string,
  action: "debt.add" | "debt.update",
) {
  await attemptAttributionWrite(async () =>
    recordAction(world, {
      entityId,
      action,
      ...(await bestEffortProvenance(at.environment, at.identity)),
    }),
  );
}

export async function debtAdd(at: KeiyakuFor, input: AddDebtInput | AddDebtDocumentInput, document: boolean) {
  const parsed = document ? addDocumentInput(input) : addInput(input);
  const creation = document ? parseDebtCreationDocument((parsed as AddDebtDocumentInput).markdown) : undefined;
  const coord = await coordinates(at);
  const world = coord.world ?? (await coord.establishWorld());
  const result = await (creation === undefined
    ? addDebt(world, parsed as AddDebtInput)
    : create(world, creation, parsed.signal));
  if (result.kind === "accepted") await recordDebtAction(at, world, result.id, "debt.add");
  return result;
}
export async function debtUpdate(at: KeiyakuFor, input: DebtUpdateInvocation) {
  const { debt: raw, ...rest } = record(input, "update input");
  const id = debtId(raw),
    coord = await coordinates(at);
  if (coord.world !== null) {
    const result = await Debts.of(coord.world)
      .debt(id)
      .update(rest as UpdateDebtInput);
    if (result.kind === "accepted" && result.changes !== undefined)
      await recordDebtAction(at, coord.world, id, "debt.update");
    return result;
  }
  updateInput(rest).signal?.throwIfAborted();
  return { kind: "refused", reason: "debt-missing" } as const;
}
export async function debtShow(at: KeiyakuFor, id: string): Promise<DebtShowResult | DebtAbsent> {
  const coord = await coordinates(at);
  return coord.world === null ? absent : Debts.of(coord.world).debt(id).read();
}
export async function debtLs(at: KeiyakuFor, input: DebtListInvocation, caller?: AkumaCaller) {
  const limit = debtRowViewLimit(input.limit);
  const coord = await coordinates(at);
  if (coord.world === null) return { kind: "debt-catalogue", absent: true } as const;
  if (caller === undefined) return Debts.of(coord.world).list(input);
  const ids = new Set(await fleetEntities(coord.world, caller, "debt"));
  return {
    ...(await listDebts(coord.world, input.selection ?? "active", limit, ids)),
    kind: "debt-catalogue" as const,
  };
}
export async function debtDoctor(at: KeiyakuFor) {
  const coord = await coordinates(at);
  return coord.world === null ? absent : Debts.of(coord.world).doctor();
}
