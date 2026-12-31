import {
  catalogueDebts,
  diagnoseDebts,
  showDebt,
  debtRowViewLimit,
  type AddDebtInput,
  type AddDebtDocumentInput,
  type UpdateDebtInput,
  type DebtAbsent,
  type DebtShowResult,
} from "../debt/index.js";
import { addDebt, create, updateDebt } from "../debt/operations.js";
import { parseDebtCreationDocument } from "../debt/document.js";
import type { DebtId } from "../debt/identity.js";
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
export type DebtUpdateInvocation = UpdateDebtInput & Readonly<{ debt: DebtId }>;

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

export async function debtAdd(at: KeiyakuFor, input: AddDebtInput | AddDebtDocumentInput) {
  const fields = "markdown" in input ? { document: parseDebtCreationDocument(input.markdown) } : { input };
  const coord = await coordinates(at);
  const world = coord.world ?? (await coord.establishWorld());
  const result =
    "input" in fields ? await addDebt(world, fields.input) : await create(world, fields.document, input.signal);
  if (result.kind === "accepted") await recordDebtAction(at, world, result.id, "debt.add");
  return result;
}
export async function debtUpdate(at: KeiyakuFor, { debt: id, ...input }: DebtUpdateInvocation) {
  const { world } = await coordinates(at);
  if (world === null) {
    input.signal?.throwIfAborted();
    return { kind: "refused", reason: "debt-missing" } as const;
  }
  const result = await updateDebt(world, id, input);
  if (result.kind === "accepted" && result.changes !== undefined) await recordDebtAction(at, world, id, "debt.update");
  return result;
}
export async function debtShow(at: KeiyakuFor, id: DebtId): Promise<DebtShowResult | DebtAbsent> {
  const { world } = await coordinates(at);
  return world === null ? absent : showDebt(world, id);
}
export async function debtLs(at: KeiyakuFor, input: DebtListInvocation, caller?: AkumaCaller) {
  const limit = debtRowViewLimit(input.limit);
  const coord = await coordinates(at);
  if (coord.world === null) return { kind: "debt-catalogue", absent: true } as const;
  const ids = caller === undefined ? undefined : new Set(await fleetEntities(coord.world, caller, "debt"));
  return catalogueDebts(coord.world, input.selection ?? "active", limit, ids);
}
export async function debtDoctor(at: KeiyakuFor) {
  const coord = await coordinates(at);
  return coord.world === null ? absent : diagnoseDebts(coord.world);
}
