import type { ContractId, JournalEntry, SnapshotId } from "../core/facts/types.js";
import type { VerificationObservation } from "../verification/observation.js";

export type ExecutionObservation =
  | Readonly<{ kind: "admitted"; contractId: ContractId; fact: JournalEntry }>
  | Readonly<{
      kind: "verification";
      contractId: ContractId;
      snapshot: SnapshotId;
      observation: VerificationObservation;
    }>
  | Readonly<{
      kind: "stage";
      contractId: ContractId;
      stage: "placement" | "continuation" | "reconciliation";
      state: "started" | "finished";
    }>;

export type ExecutionObserver = (event: ExecutionObservation) => void | PromiseLike<void>;

/** Observation failure cannot change execution, admission, or process custody. */
export function observeExecution(observer: ExecutionObserver | undefined, event: ExecutionObservation): void {
  try {
    void Promise.resolve(observer?.(event)).catch(() => undefined);
  } catch {
    // A consumer controls observation only, not the operation being observed.
  }
}
