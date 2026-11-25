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
  type CheckoutCollision,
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
const normalPlacementReasonSchema = z.union([
  z.strictObject({ kind: z.literal("delivery-missing") }).readonly(),
  z
    .strictObject({
      kind: z.literal("prerequisites-unsatisfied"),
      unmet: z.array(unmetPrerequisiteSchema).min(1).readonly(),
    })
    .readonly(),
  z
    .strictObject({ kind: z.literal("gates-unsatisfied"), unmet: z.array(requirementProblemSchema).min(1).readonly() })
    .readonly(),
]);
export type PlacementReason =
  | z.output<typeof normalPlacementReasonSchema>
  | ActiveReason
  | TargetLifecycleReason
  | TargetWorkspaceReason
  | Readonly<{ kind: "target-missing" }>
  | CheckoutCollision
  | IntegrationProblem;
export type CompactPlacementStop =
  | PlacementReason
  | Retry
  | Readonly<{ kind: "failed"; diagnostic: string }>
  | Readonly<{
      kind: "target-content-identical";
      target: string;
      expected: SnapshotId;
      observed: SnapshotId;
    }>
  | Readonly<{
      kind: "target-moved";
      target: string;
      integration: SnapshotId;
      observed: SnapshotId | null;
    }>
  | ExecutionIssue
  | Readonly<{ kind: "physical-lag" }>;
export type CompactScope = Readonly<{
  filesChanged?: number;
  insertions?: number;
  deletions?: number;
  paths?: readonly string[];
}>;
export const placedSchema = z
  .strictObject({
    kind: z.literal("placed"),
    integration: snapshotIdSchema,
    target: z.string().exactOptional(),
    predecessor: snapshotIdSchema.exactOptional(),
    diff: z.string().exactOptional(),
  })
  .readonly();
const unmetItemSchema = z
  .strictObject({
    contractId: contractIdSchema.exactOptional(),
    gate: gateSchema.exactOptional(),
    requirement: requirementIdSchema.exactOptional(),
    state: z.enum(["missing", "active", "abandoned", "unsatisfied", "stale"]),
    summary: z.string().exactOptional(),
    staleReason: z.enum(["snapshot-changed", "candidate-content-changed"]).exactOptional(),
  })
  .readonly();
export const normalPlacementSchema = z
  .strictObject({
    kind: z.enum(["placed", "delivery-missing", "prerequisites-unsatisfied", "gates-unsatisfied"]),
    integration: snapshotIdSchema.exactOptional(),
    target: z.string().exactOptional(),
    predecessor: snapshotIdSchema.exactOptional(),
    diff: z.string().exactOptional(),
    unmet: z.array(unmetItemSchema).min(1).readonly().exactOptional(),
  })
  .readonly();
export type Placement = Placed | CompactPlacementStop;
export type Placed = z.output<typeof placedSchema>;

export function placementOutcome(
  stop: Readonly<{ kind: CompactPlacementStop["kind"] | "placed" }>,
): "benign" | "retry" | "failed" {
  switch (stop.kind) {
    case "placed":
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
    case "checkout-not-followable":
    case "not-based-on-target":
    case "unrelated-histories":
    case "integration-conflict":
    case "integration-unsupported":
    case "failed":
    case "target-moved":
    case "execution-stopped":
      return "failed";
    default: {
      const exhaustive: never = stop.kind;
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

function placementConclusion(
  result: Exclude<PlacementAttempt, { kind: "accepted" | "target-moved" }>,
): CompactPlacementStop {
  switch (result.kind) {
    case "refused": {
      const reason = result.refusal;
      if (reason.kind === "gates-unsatisfied") return { kind: reason.kind, unmet: unmetGateProblems(reason.unmet) };
      return reason.kind === "target-workspace-unavailable" || reason.kind === "integration-failed"
        ? compactReason(reason)
        : reason;
    }
    case "placement-failed":
      return { kind: "failed", diagnostic: result.diagnostic };
    case "target-content-identical":
      return result;
    case "retry":
      return compactRetry(result.reason);
    default:
      return compactRetry(result);
  }
}

type CompletionInput = Readonly<{
  channel: GitDecodeChannel;
  repository: GitRepository;
  checkpoint: ContractCheckpoint;
  progress: ProtocolProgress;
  signal?: AbortSignal;
}>;

type CompletionResult = Readonly<{ checkpoint: ContractCheckpoint; placement: Placement }>;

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
  const stopped = (placement: CompactPlacementStop): CompletionResult => {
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
          kind: "target-moved",
          target: attempt.target,
          integration: attempt.integration,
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
    return stopped(stop);
  }
}
