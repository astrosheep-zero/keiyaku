import { z } from "zod";
import type { ContractState, SnapshotId } from "../core/facts/types.js";
import { snapshotIdSchema, contractIdSchema } from "../git/identity.js";
import type { DeliveryDiffScope } from "../git/integration.js";
export { readPlacementDiffStat } from "../git/integration.js";
import { requirementIdSchema, gateSchema } from "./result-leaves.js";
import type { GateReport } from "../core/facts/gate.js";
import type { GitRepository } from "../git/process.js";
import type { GitDecodeChannel } from "../git/read-observation.js";
import { admitPlacement, confirmPlacement, type PlacementProtocolResult } from "./placement.js";
import { reintegrateOperation, type ReintegrationResult } from "./reintegrate.js";
import {
  contractCheckpoint,
  executionIssue,
  isOperationalStop,
  type ContractCheckpoint,
  type ProtocolProgress,
} from "./progress.js";
import { timestamp } from "./operations.js";
import {
  compactRetry,
  compactReason,
  type ActiveReason,
  type ExecutionIssue,
  type IntegrationProblem,
  type Retry,
  type TargetLifecycleReason,
  type TargetWorkspaceReason,
} from "./result-reasons.js";

const MAX_REINTEGRATION_CYCLES = 3;

export const requirementProblemSchema = z
  .strictObject({
    gate: gateSchema,
    requirement: requirementIdSchema,
    state: z.enum(["missing", "unsatisfied", "stale"]),
    summary: z.string().exactOptional(),
    staleReason: z.enum(["snapshot-changed", "candidate-content-changed"]).exactOptional(),
  })
  .readonly();
export type RequirementProblem = z.output<typeof requirementProblemSchema>;

/** Select already-adjudicated unmet requirements; never recompute currentness. */
export function unmetGateProblems(reports: readonly GateReport[]): readonly RequirementProblem[] {
  return reports
    .filter((report) => !report.satisfied)
    .flatMap((report) =>
      report.requirements.flatMap(({ requirement, current }): RequirementProblem[] => {
        const coordinate = { gate: report.gate, requirement };
        if (current.kind === "missing") return [{ ...coordinate, state: "missing" }];
        if (current.kind === "attested")
          return current.verdict === "satisfied"
            ? []
            : [
                {
                  ...coordinate,
                  state: "unsatisfied",
                  ...(current.summary === undefined ? {} : { summary: current.summary }),
                },
              ];
        if (current.kind === "applicability-pending") {
          throw new Error("integration-based gate judgment cannot have pending applicability");
        }
        return [
          {
            ...coordinate,
            state: "stale",
            ...(current.reason === undefined ? {} : { staleReason: current.reason.kind }),
          },
        ];
      }),
    );
}

export const unmetPrerequisiteSchema = z
  .strictObject({
    contractId: contractIdSchema,
    state: z.enum(["missing", "active", "abandoned"]),
  })
  .readonly();
export type PlacementReason =
  | Readonly<{ kind: "delivery-missing" }>
  | Readonly<{ kind: "prerequisites-unsatisfied"; unmet: readonly z.output<typeof unmetPrerequisiteSchema>[] }>
  | Readonly<{ kind: "gates-unsatisfied"; unmet: readonly RequirementProblem[] }>
  | ActiveReason
  | TargetLifecycleReason
  | TargetWorkspaceReason
  | Readonly<{ kind: "target-missing" }>
  | IntegrationProblem;
export type PlacementStopReason =
  | PlacementReason["kind"]
  | Retry["kind"]
  | ExecutionIssue["kind"]
  | "failed"
  | "target-content-identical"
  | "target-moved"
  | "physical-lag";
export type CompactScope = Readonly<{
  filesChanged?: number;
  insertions?: number;
  deletions?: number;
  paths?: readonly string[];
}>;
export type PlacementReceipt =
  | Readonly<{ placed: true; after: SnapshotId; target?: string; before?: SnapshotId; diff?: string }>
  | PlacementStop;
export type Placed = Extract<PlacementReceipt, { placed: true }>;
export type PlacementStop = Readonly<{
  placed: false;
  target?: string;
  expected?: SnapshotId;
  observed?: SnapshotId | null;
  diagnostic?: string;
}> &
  (
    | Readonly<{ reason: "gates-unsatisfied"; unmet: readonly RequirementProblem[]; blockedBy?: never }>
    | Readonly<{
        reason: "prerequisites-unsatisfied";
        blockedBy: readonly z.output<typeof unmetPrerequisiteSchema>[];
        unmet?: never;
      }>
    | Readonly<{
        reason: Exclude<PlacementStopReason, "gates-unsatisfied" | "prerequisites-unsatisfied">;
        unmet?: never;
        blockedBy?: never;
      }>
  );
export const normalPlacementSchema = z.union([
  z
    .strictObject({
      placed: z.literal(true),
      after: snapshotIdSchema,
      before: snapshotIdSchema.exactOptional(),
      diff: z.string().exactOptional(),
      target: z.string().exactOptional(),
    })
    .readonly(),
  z
    .strictObject({
      placed: z.literal(false),
      reason: z.enum([
        "delivery-missing",
        "prerequisites-unsatisfied",
        "gates-unsatisfied",
        "target-content-identical",
      ]),
      target: z.string().exactOptional(),
      expected: snapshotIdSchema.exactOptional(),
      observed: snapshotIdSchema.nullable().exactOptional(),
      unmet: z.array(requirementProblemSchema).min(1).readonly().exactOptional(),
      blockedBy: z.array(unmetPrerequisiteSchema).min(1).readonly().exactOptional(),
    })
    .readonly(),
]);

export function placementOutcome(reason: PlacementStopReason): "benign" | "retry" | "failed" {
  switch (reason) {
    case "gates-unsatisfied":
    case "prerequisites-unsatisfied":
    case "delivery-missing":
    case "physical-lag":
    case "target-content-identical":
      return "benign";
    case "retry":
      return "retry";
    case "contract-missing":
    case "terminal":
    case "target-contract-missing":
    case "target-contract-terminal":
    case "target-workspace-unavailable":
    case "target-missing":
    case "not-based-on-target":
    case "unrelated-histories":
    case "integration-conflict":
    case "integration-unsupported":
    case "failed":
    case "target-moved":
    case "execution-stopped":
      return "failed";
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

export function compactScope(scope: DeliveryDiffScope): CompactScope {
  return {
    ...(scope.filesChanged === 0 ? {} : { filesChanged: scope.filesChanged }),
    ...(scope.insertions === 0 ? {} : { insertions: scope.insertions }),
    ...(scope.deletions === 0 ? {} : { deletions: scope.deletions }),
    ...(scope.paths === undefined || scope.paths.length === 0 ? {} : { paths: scope.paths }),
  };
}

type PlacementAttempt = PlacementProtocolResult | ReintegrationResult;

function placementConclusion(result: Exclude<PlacementAttempt, { kind: "accepted" | "target-moved" }>): PlacementStop {
  const stopped = { placed: false as const };
  switch (result.kind) {
    case "refused": {
      const refusal = result.refusal;
      if (refusal.kind === "gates-unsatisfied")
        return { ...stopped, reason: refusal.kind, unmet: unmetGateProblems(refusal.unmet) };
      if (refusal.kind === "prerequisites-unsatisfied")
        return { ...stopped, reason: refusal.kind, blockedBy: refusal.unmet };
      const problem =
        refusal.kind === "target-workspace-unavailable" || refusal.kind === "integration-failed"
          ? compactReason(refusal)
          : refusal;
      return {
        ...stopped,
        reason: problem.kind,
        ...("targetContractId" in problem ? { target: problem.targetContractId } : {}),
        ...("targetHead" in problem ? { observed: problem.targetHead } : {}),
        ...("conflictPaths" in problem
          ? { diagnostic: problem.conflictPaths.join(", ") }
          : "reason" in problem
            ? { diagnostic: problem.reason }
            : {}),
      };
    }
    case "placement-failed":
      return { ...stopped, reason: "failed", diagnostic: result.diagnostic };
    case "target-content-identical":
      return {
        ...stopped,
        reason: result.kind,
        target: result.target,
        expected: result.expected,
        observed: result.observed,
      };
    default: {
      const retry = compactRetry(result.kind === "retry" ? result.reason : result);
      return {
        ...stopped,
        reason: "retry",
        diagnostic: [retry.reason, "diagnostic" in retry ? retry.diagnostic : undefined].filter(Boolean).join(": "),
      };
    }
  }
}

type CompletionInput = Readonly<{
  channel: GitDecodeChannel;
  repository: GitRepository;
  checkpoint: ContractCheckpoint;
  progress: ProtocolProgress;
  signal?: AbortSignal;
}>;

type CompletionResult = Readonly<{ checkpoint: ContractCheckpoint; placement: PlacementReceipt }>;

async function placeCurrentCandidate(input: CompletionInput, state: ContractState) {
  input.signal?.throwIfAborted();
  input.progress.observe({ kind: "stage", contractId: state.id, stage: "placement", state: "started" });
  try {
    return await admitPlacement({
      channel: input.channel,
      repository: input.repository,
      progress: input.progress,
      target: state.coordinates.target,
      placement: { contractId: state.id, at: timestamp() },
    });
  } finally {
    input.progress.observe({ kind: "stage", contractId: state.id, stage: "placement", state: "finished" });
  }
}

/** Advance one contract. The trigger owns the leading act; this node owns no other contract. */
export async function completeCandidate(input: CompletionInput): Promise<CompletionResult> {
  let checkpoint = input.checkpoint;
  const {
    id,
    coordinates: { target },
  } = checkpoint.state;
  const { progress } = input;
  const stopped = (placement: PlacementStop): CompletionResult => {
    progress.recordCandidate(id, placement);
    return { checkpoint, placement };
  };
  try {
    input.signal?.throwIfAborted();
    progress.recordCandidate(id, undefined);
    for (let cycles = 0; ; cycles += 1) {
      input.signal?.throwIfAborted();
      const attempt = await placeCurrentCandidate(input, checkpoint.state);
      if (attempt.kind === "accepted") {
        checkpoint = contractCheckpoint(attempt);
        return { checkpoint, placement: attempt.placement };
      }
      if (attempt.kind !== "target-moved") return stopped(placementConclusion(attempt));
      if (target === undefined) throw new Error("targetless placement reported destination movement");
      if (cycles === MAX_REINTEGRATION_CYCLES)
        return stopped({
          placed: false,
          reason: "target-moved",
          target: attempt.target,
          expected: attempt.integration,
          observed: attempt.observed,
        });
      input.signal?.throwIfAborted();
      const reintegrated = await reintegrateOperation({
        channel: input.channel,
        repository: input.repository,
        progress,
        contractId: id,
        target,
      });
      if (reintegrated.kind !== "accepted") return stopped(placementConclusion(reintegrated));
      checkpoint = contractCheckpoint(reintegrated);
    }
  } catch (error) {
    if (!isOperationalStop(error, input.signal)) throw error;
    const stop = executionIssue(error, input.signal);
    checkpoint = progress.checkpoint(id) ?? checkpoint;
    // An observed historical claim is not movement by this invocation.
    const claim = checkpoint.state.terminal;
    if (claim?.kind === "claimed" && progress.hasFact(claim)) {
      progress.recordStop({ contractId: id, ...stop });
      return { checkpoint, placement: confirmPlacement(progress, checkpoint.state) };
    }
    return stopped({ placed: false, reason: stop.kind, diagnostic: `${stop.reason}: ${stop.diagnostic}` });
  }
}
