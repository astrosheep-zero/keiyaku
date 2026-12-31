import { isKeiyakuError } from "../errors.js";
import type { DebtId } from "../debt/identity.js";
import type { ContractId, ContractState } from "../core/facts/types.js";
import {
  withPrivateStatePublicationSeat,
  isPrivateStateSeatContention,
  type PrivateStateSeatCloseLag,
} from "../git/private-state-seat.js";
import type { GitDecodeChannel } from "../git/read-observation.js";
import { GitPlumbingError, type GitRepository } from "../git/process.js";
import { SqliteTransactionLockError, type HeldSqliteTransactionLock } from "../coordination/sqlite-transaction-lock.js";
import { settleDebt, type SettledDebtResult } from "../debt/operations.js";
import { acquireDebtSettlementFence, observeDebtHolder, publishDebtHolderRelease, type DebtHolder } from "./holder.js";
import { World } from "../world.js";

export type SettlementAction = Readonly<{ kind: "debt"; debtId: DebtId; action: "done" }>;
export type SettlementLag = Readonly<{
  kind: "settlement-failed";
  surface: "debt-holder" | "debt";
  contractId: ContractId;
  debtId?: DebtId;
  path?: string;
  diagnostic: string;
  retryable?: true;
}>;
export type SettlementReport = Readonly<{
  actions: readonly SettlementAction[];
  lags: readonly SettlementLag[];
  seatClose?: readonly PrivateStateSeatCloseLag[];
}>;

type SettlementProgress = Readonly<{
  recordSettlement(contractId: ContractId, report: SettlementReport): void;
}>;

function operational(error: unknown): error is Error {
  return (
    error instanceof Error &&
    !(
      isKeiyakuError(error, "authority-corruption") ||
      error instanceof TypeError ||
      error instanceof RangeError ||
      error instanceof ReferenceError ||
      error instanceof SyntaxError
    ) &&
    (error instanceof GitPlumbingError ||
      error instanceof SqliteTransactionLockError ||
      ("code" in error && typeof error.code === "string" && /^E[A-Z0-9]+$/u.test(error.code)))
  );
}

function debtFailure(result: Exclude<SettledDebtResult, { kind: "changed" | "unchanged" }>): string {
  return result.kind === "retry"
    ? `Debt settlement requires retry: ${result.reason}`
    : `Debt settlement refused: ${result.reason}${"state" in result ? ` (${result.state})` : ""}`;
}

function isHeldFor(holder: DebtHolder | undefined, debtId: DebtId): holder is DebtHolder {
  return holder?.disposition === "held" && holder.debtId === debtId;
}

type SettlementEvidence = {
  actions: SettlementAction[];
  lags: SettlementLag[];
  seatClose?: readonly PrivateStateSeatCloseLag[];
};

export async function settle(
  input: Readonly<{
    repository: GitRepository;
    channel: GitDecodeChannel;
    state: ContractState | null;
    progress?: SettlementProgress;
  }>,
): Promise<SettlementReport> {
  const report: SettlementEvidence = { actions: [], lags: [] };
  const { state, channel, progress } = input;
  if (state?.terminal?.kind !== "claimed") return report;

  const contractId = state.id;
  const repository = { ...input.repository, effectiveCwd: input.repository.primaryWorktree };
  const observe = () => observeDebtHolder(repository, channel, contractId);
  const record = (evidence: Partial<SettlementReport>): void => {
    if (evidence.actions !== undefined) report.actions.push(...evidence.actions);
    if (evidence.lags !== undefined) report.lags.push(...evidence.lags);
    if (evidence.seatClose !== undefined) report.seatClose = evidence.seatClose;
    progress?.recordSettlement(contractId, { actions: [], lags: [], ...evidence });
  };
  let coordinate: Pick<SettlementLag, "surface" | "debtId"> = { surface: "debt-holder" };
  const recordLag = (diagnostic: string, retryable = false, at = coordinate): void => {
    const base = { kind: "settlement-failed" as const, contractId, ...at, diagnostic };
    record({ lags: [retryable ? { ...base, retryable: true } : base] });
  };

  let fence: HeldSqliteTransactionLock | undefined;
  let closeCoordinate = coordinate;
  let exceptional = false;
  try {
    const { holder: hint } = await observe();
    if (hint?.disposition !== "held") return report;
    const debtId = hint.debtId;
    coordinate = { surface: "debt", debtId };
    fence = await acquireDebtSettlementFence(repository, debtId);
    closeCoordinate = { surface: "debt-holder", debtId };
    coordinate = { surface: "debt-holder" };
    const { holder: current } = await observe();
    if (!isHeldFor(current, debtId)) return report;
    coordinate = { surface: "debt", debtId };
    const result = await settleDebt(await World.at(repository.primaryWorktree), debtId);
    if (result.kind === "changed") {
      record({ actions: [{ kind: "debt", debtId, action: "done" }] });
      if (result.cleanup !== undefined) recordLag(result.cleanup);
    } else if (result.kind !== "unchanged") {
      recordLag(debtFailure(result), result.kind === "retry");
      return report;
    }

    coordinate = closeCoordinate;
    const onCloseLag = (lag: PrivateStateSeatCloseLag) => record({ seatClose: [lag] });
    const outcome = await withPrivateStatePublicationSeat(
      repository,
      async (seat) => {
        const { snapshot, holder } = await observe();
        if (!isHeldFor(holder, debtId)) return;
        const failure = await publishDebtHolderRelease(repository, snapshot, holder, seat);
        if (failure !== undefined) recordLag(`Debt holder release requires retry: ${failure}`, true);
      },
      { onCloseLag },
    );
    if (outcome.closeLag !== undefined) onCloseLag(outcome.closeLag);
  } catch (error) {
    if (isPrivateStateSeatContention(error)) recordLag(`Debt holder release requires retry: ${error.message}`, true);
    else if (operational(error))
      recordLag(error.message, error instanceof SqliteTransactionLockError && error.reason === "timeout");
    else {
      exceptional = true;
      throw error;
    }
  } finally {
    try {
      fence?.close();
    } catch (error) {
      if (operational(error)) recordLag(error.message, false, closeCoordinate);
      else if (!exceptional) throw error;
    }
  }
  return report;
}
