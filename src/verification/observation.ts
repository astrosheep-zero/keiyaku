import type { SnapshotId } from "../core/facts/types.js";

type PhaseCoordinate = Readonly<{
  phase: "materialize" | "setup" | "declaration" | "cleanup";
  cwd?: string;
  name?: string;
  command?: string;
}>;
type Output = Readonly<{ stream: "stdout" | "stderr"; text: string }>;
type AttemptEvent = PhaseCoordinate &
  (
    | Readonly<{ kind: "phase"; state: "started" | "finished"; outcome?: string; elapsedMs?: number }>
    | (Readonly<{ kind: "output" }> & Output)
  );

/** Attempt-local observations, never testimony, liveness, or recovery authority. */
export type VerificationObservation = AttemptEvent &
  Readonly<{
    requirement: string;
    snapshot: SnapshotId;
    index: number;
    total: number;
  }>;

type Attempt = Readonly<{
  requirement: string;
  candidate: SnapshotId;
  index: number;
  total: number;
  observe?: (event: VerificationObservation) => void;
}>;

export function observe(input: Attempt, event: AttemptEvent): void {
  try {
    input.observe?.({
      ...event,
      requirement: input.requirement,
      index: input.index,
      total: input.total,
      snapshot: input.candidate,
    });
  } catch {
    /* Observation does not own execution. */
  }
}

export async function observeCommand<Result>(
  input: Attempt,
  coordinate: PhaseCoordinate,
  run: (onOutput: (output: Output) => void) => Promise<Result>,
  describe: (result: Result) => string,
): Promise<Result> {
  const started = performance.now();
  observe(input, { kind: "phase", ...coordinate, state: "started" });
  const result = await run((output) => observe(input, { kind: "output", ...coordinate, ...output }));
  observe(input, {
    kind: "phase",
    ...coordinate,
    state: "finished",
    outcome: describe(result),
    elapsedMs: performance.now() - started,
  });
  return result;
}
