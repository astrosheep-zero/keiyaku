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
import { resolve } from "node:path";
import { isKeiyakuError } from "../errors.js";
import { GitPlumbingError } from "../git/process.js";
import { addDebt, create, updateDebt, type ExternalNeedResolver } from "../debt/operations.js";
import { parseDebtCreationDocument } from "../debt/document.js";
import type { DebtId } from "../debt/identity.js";
import { attemptAttributionWrite, recordAction, fleetEntities } from "../attribution/index.js";
import type { AkumaCaller } from "../akuma/caller.js";
import type { WorldRoot } from "../world.js";
import { contractNeedResolver } from "../settlement/debt-needs.js";
import { bestEffortProvenance } from "./keiyaku-identity.js";
import { invocationCoordinates, type InvocationCoordinates } from "./keiyaku-coordinates.js";
import { Repo, scopeForRepo } from "./repo.js";
import type { KeiyakuFor } from "./keiyaku.js";
import type { LifecycleSelection } from "../bounded-list.js";

type DebtListInvocation = Readonly<{
  selection?: LifecycleSelection;
  limit?: number;
}>;
export type DebtUpdateInvocation = UpdateDebtInput & Readonly<{ debt: DebtId }>;

const coordinates = ({ cwd, environment }: KeiyakuFor) => invocationCoordinates({ cwd, environment, use: "none" });
const absent: DebtAbsent = { kind: "absent" };

async function optionalRepo(path: string, gitPath: string | undefined): Promise<Repo | undefined> {
  try {
    return await Repo.at(path, gitPath === undefined ? undefined : { gitPath });
  } catch (error) {
    if (isKeiyakuError(error, "no-git-world") || error instanceof GitPlumbingError) return undefined;
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") return undefined;
    throw error;
  }
}

function externalNeeds(
  at: KeiyakuFor,
  coord: InvocationCoordinates,
  world: WorldRoot,
  signal?: AbortSignal,
): ExternalNeedResolver {
  const path = at.repo === undefined ? world : resolve(coord.cwd, at.repo);
  return async (ids) => {
    signal?.throwIfAborted();
    const repo = await optionalRepo(path, at.environment.KEIYAKU_GIT_PATH);
    signal?.throwIfAborted();
    if (repo === undefined) return new Map();
    const scope = scopeForRepo(repo);
    const repository = signal === undefined ? scope : { ...scope, signal };
    return (await contractNeedResolver(repository, world)?.(ids)) ?? new Map();
  };
}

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
  const resolveExternal = externalNeeds(at, coord, world, input.signal);
  const result =
    "input" in fields
      ? await addDebt(world, fields.input, resolveExternal)
      : await create(world, fields.document, input.signal, resolveExternal);
  if (result.kind === "accepted") await recordDebtAction(at, world, result.id, "debt.add");
  return result;
}
export async function debtUpdate(at: KeiyakuFor, { debt: id, ...input }: DebtUpdateInvocation) {
  const coord = await coordinates(at);
  const { world } = coord;
  if (world === null) {
    input.signal?.throwIfAborted();
    return { kind: "refused", reason: "debt-missing" } as const;
  }
  const result = await updateDebt(world, id, input, externalNeeds(at, coord, world, input.signal));
  if (result.kind === "accepted" && result.changes !== undefined) await recordDebtAction(at, world, id, "debt.update");
  return result;
}
export async function debtShow(at: KeiyakuFor, id: DebtId): Promise<DebtShowResult | DebtAbsent> {
  const coord = await coordinates(at);
  return coord.world === null ? absent : showDebt(coord.world, id, externalNeeds(at, coord, coord.world));
}
export async function debtLs(at: KeiyakuFor, input: DebtListInvocation, caller?: AkumaCaller) {
  const limit = debtRowViewLimit(input.limit);
  const coord = await coordinates(at);
  if (coord.world === null) return { kind: "debt-catalogue", absent: true } as const;
  const ids = caller === undefined ? undefined : new Set(await fleetEntities(coord.world, caller, "debt"));
  return catalogueDebts(coord.world, input.selection ?? "active", limit, ids, externalNeeds(at, coord, coord.world));
}
export async function debtDoctor(at: KeiyakuFor) {
  const coord = await coordinates(at);
  return coord.world === null ? absent : diagnoseDebts(coord.world, externalNeeds(at, coord, coord.world));
}
