import type { ContractId } from "../core/facts/types.js";
import { debtDisposition, selectDebts, type ExternalNeedState, type ExternalNeedStates } from "../debt/board.js";
import { isContractNeedId } from "../debt/identity.js";
import { readDebtBoard, type ExternalNeedResolver } from "../debt/operations.js";
import { isKeiyakuError } from "../errors.js";
import { contractJournalPaths } from "../git/identity.js";
import { observeReadableContractJournals } from "../git/observe.js";
import { GitPlumbingError, type GitRepository } from "../git/process.js";
import {
  withGitDecodeChannel,
  withGitTargetedReadObservation,
  type GitDecodeChannel,
} from "../git/read-observation.js";
import type { GitSnapshot } from "../git/repository.js";
import { World, type WorldRoot } from "../world.js";

function occupiesJournalPath(paths: GitSnapshot["paths"], path: string): boolean {
  // A targeted read also returns a non-tree ancestor that obstructs the exact path.
  for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
    if (paths.has(path.slice(0, end))) return true;
  }
  return false;
}

export async function observeContractNeedStates(
  repository: GitRepository,
  channel: GitDecodeChannel,
  ids: readonly ContractId[],
): Promise<ExternalNeedStates> {
  if (ids.length === 0) return new Map();
  try {
    return await withGitTargetedReadObservation(
      repository,
      channel,
      { paths: ids.flatMap(contractJournalPaths) },
      async (read) => {
        const { journals } = await observeReadableContractJournals(read, undefined, new Set(ids));
        return new Map(
          ids.map((id): [ContractId, ExternalNeedState] => {
            const journal = journals.get(id);
            if (journal !== undefined) {
              const terminal = journal.state.terminal;
              return [id, terminal === null ? "active" : terminal.kind === "claimed" ? "accepted" : "abandoned"];
            }
            const occupied = contractJournalPaths(id).some((path) => occupiesJournalPath(read.snapshot.paths, path));
            return [id, occupied ? "unknown" : "missing"];
          }),
        );
      },
    );
  } catch (error) {
    repository.signal?.throwIfAborted();
    if (!(error instanceof GitPlumbingError || isKeiyakuError(error, "authority-corruption"))) throw error;
    return new Map(ids.map((id) => [id, "unknown"]));
  }
}

export async function observeUnlockedDebts(
  repository: GitRepository,
  channel: GitDecodeChannel,
  satisfiedIds: ReadonlySet<string>,
) {
  if (satisfiedIds.size === 0) return [];
  const board = await readDebtBoard(await World.prove(repository.primaryWorktree));
  const candidates = [...board.debts.values()].filter(
    (debt) => debt.state === "open" && debt.needs.some((id) => satisfiedIds.has(id)),
  );
  if (candidates.length === 0) return [];
  const contractIds = [...new Set(candidates.flatMap(({ needs }) => needs.filter(isContractNeedId)))];
  const external = await observeContractNeedStates(repository, channel, contractIds);
  const observed = { ...board, external };
  const ready = new Set(candidates.filter((debt) => debtDisposition(observed, debt) === "ready").map(({ id }) => id));
  return selectDebts(observed, "active", ready).map(({ id, priority, title }) => ({ id, priority, title }));
}

export function contractNeedResolver(
  repository: GitRepository | undefined,
  world: WorldRoot | null,
): ExternalNeedResolver | undefined {
  if (repository === undefined || repository.primaryWorktree !== world) return undefined;
  return (ids) =>
    ids.length === 0
      ? Promise.resolve(new Map())
      : withGitDecodeChannel(repository, (channel) => observeContractNeedStates(repository, channel, ids));
}
