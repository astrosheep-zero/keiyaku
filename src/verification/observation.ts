import type { SnapshotId } from "../core/facts/types.js";

/** Attempt-local observations, never testimony, liveness, or recovery authority. */
export type VerificationObservation =
  | Readonly<{
      kind: "phase";
      phase: "materialize" | "setup" | "declaration" | "cleanup";
      cwd?: string;
      name?: string;
      command?: string;
      requirement: string;
      snapshot: SnapshotId;
      index: number;
      total: number;
      state: "started" | "finished";
      outcome?: string;
      elapsedMs?: number;
    }>
  | Readonly<{
      kind: "output";
      phase: "materialize" | "setup" | "declaration" | "cleanup";
      cwd?: string;
      name?: string;
      command?: string;
      requirement: string;
      snapshot: SnapshotId;
      index: number;
      total: number;
      stream: "stdout" | "stderr";
      text: string;
    }>;
