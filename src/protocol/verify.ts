import { z } from "zod";
import { snapshotIdSchema } from "../git/identity.js";
import type { AttestationData, ChangeId, ContractState, SnapshotId } from "../core/facts/types.js";
import {
  activeContract,
  targetContractRefusal,
  type ActiveContractRefusal,
  type TargetContractRefusal,
} from "../core/facts/observation.js";
import { dependencyKeySet } from "../core/subject.js";
import { decideAttestation, type AttestationInput } from "../core/verbs/attestation.js";
import { holdVerificationSnapshot, materializeScratchCandidate, ScratchMaterializationError } from "../git/scratch.js";
import { associateVerificationSnapshot } from "../git/repository.js";
import { projectSettings } from "../settings.js";
import { executeVerification } from "../verification/execution.js";
import { contractJournal, observeContractsAt } from "../git/observe.js";
import {
  VERIFIED,
  verificationRequirement,
  type VerificationDeclarationRefusal,
  type VerificationDefinition,
} from "../verification/declaration.js";
import { prepareDelivery, deliveryIntegrationSnapshots, type MechanicalPreparationRefusal } from "./deliver.js";
import { admitIntent } from "./intent.js";
import { mintAttempts, type AcceptedAdmission } from "./attempt.js";
import { runBoundedAttempts, type ProtocolResult } from "./run.js";
import { timestamp, type DocumentDerivation, type MutationOperationInput } from "./operations.js";
import { executionStop, type ContractCheckpoint } from "./progress.js";
import { normalPlacementSchema, type PlacementReceipt } from "./completion.js";
import { compactRetry, type ActiveReason, type Retry } from "./result-reasons.js";

const checkCoordinate = {
  index: z.number().int().positive(),
  requirement: z.string().min(1),
  retainedPath: z.string().exactOptional(),
};
type UnavailableCandidate = Readonly<{ kind: "candidate-unavailable"; diagnostic: string }>;
export type VerificationRuntimeStop =
  | UnavailableCandidate
  | Readonly<{ kind: "unknown-exit" | "cancelled"; diagnostic?: string }>
  | Readonly<{ kind: "spawn-error" | "environment-failure"; diagnostic: string }>
  | Readonly<{ kind: "environment-hook-failure"; name: string; diagnostic: string }>;
export type VerificationAdmissionStop =
  | Readonly<{ kind: "refused"; reason: ActiveReason }>
  | UnavailableCandidate
  | Retry
  | Readonly<{ kind: "cancelled" }>;
export type VerificationStop = VerificationRuntimeStop | VerificationAdmissionStop;
const normalAdmissionSchema = z.enum(["admitted", "reused", "unrecorded"]);
type NormalAdmission = z.output<typeof normalAdmissionSchema>;
export function verificationAdmissionOutcome(
  admission: NormalAdmission | VerificationAdmissionStop,
): "benign" | "retry" | "failed" {
  if (typeof admission === "string") return "benign";
  switch (admission.kind) {
    case "retry":
      return "retry";
    case "refused":
    case "candidate-unavailable":
    case "cancelled":
      return "failed";
    default: {
      const exhaustive: never = admission;
      return exhaustive;
    }
  }
}

type TerminalCheckCoordinate = Readonly<{ index: number; requirement: string; retainedPath?: string }>;
type TerminalCheck = TerminalCheckCoordinate & Readonly<{ admission: NormalAdmission | VerificationAdmissionStop }>;
export type VerificationCheck =
  | (TerminalCheck & Readonly<{ status: "satisfied" }>)
  | (TerminalCheck & Readonly<{ status: "unsatisfied"; summary: string }>)
  | (TerminalCheckCoordinate & Readonly<{ status: "stopped"; stop: VerificationRuntimeStop }>);
export const normalVerificationCheckSchema = z
  .strictObject({
    ...checkCoordinate,
    admission: normalAdmissionSchema,
    status: z.enum(["satisfied", "unsatisfied"]),
    summary: z.string().exactOptional(),
  })
  .readonly();
export const verifyNormalValueSchema = z
  .strictObject({
    snapshot: snapshotIdSchema,
    verdict: z.enum(["satisfied", "unsatisfied"]),
    checks: z.array(normalVerificationCheckSchema).min(1).readonly(),
    placement: normalPlacementSchema.exactOptional(),
  })
  .readonly();
export type VerifyValue = Readonly<{
  snapshot: SnapshotId;
  verdict: "satisfied" | "unsatisfied" | "incomplete";
  checks: readonly VerificationCheck[];
  placement?: PlacementReceipt;
}>;

type VerifyAcceptedValue = Omit<VerifyValue, "placement">;

type VerifyRefusal =
  | Readonly<{ kind: "verification-index-out-of-range"; total: number }>
  | ActiveContractRefusal
  | TargetContractRefusal
  | MechanicalPreparationRefusal
  | VerificationDeclarationRefusal;
export type VerificationMode = "optimistic" | "strict";

type VerifyOperationInput = MutationOperationInput &
  Readonly<{
    deriveDocument(state: ContractState): DocumentDerivation;
    includeDirty: boolean;
    index?: number;
    verificationMode?: VerificationMode;
    requireBranchesToBeUpToDate: boolean;
    signal?: AbortSignal;
  }>;
export type VerifyOperationResult =
  | Readonly<{ kind: "refused"; refusal: VerifyRefusal }>
  | Readonly<{ kind: "accepted"; checkpoint?: ContractCheckpoint; value: VerifyAcceptedValue }>;

type PreparedVerification = Readonly<{
  kind: "prepared";
  checkpoint: ContractCheckpoint;
  definition: VerificationDefinition;
  snapshot: SnapshotId;
  changeId: ChangeId;
}>;

async function prepareVerification(
  input: VerifyOperationInput,
  holdIntegration: (snapshot: SnapshotId) => Promise<void>,
): Promise<PreparedVerification | Extract<VerifyOperationResult, { kind: "refused" }>> {
  input.signal?.throwIfAborted();
  const observed = await observeContractsAt(input.scope, input.channel, [input.contractId], { after: true });
  const state = activeContract(observed.decision, input.contractId);
  if ("kind" in state) return { kind: "refused", refusal: state };
  const targetRefusal = targetContractRefusal(observed.decision, state.coordinates.target);
  if (targetRefusal !== undefined) return { kind: "refused", refusal: targetRefusal };
  const derivation = input.deriveDocument(state);
  if (derivation.verification.kind === "refused") return { kind: "refused", refusal: derivation.verification.refusal };
  const definition = derivation.verification.data;
  if (input.index !== undefined && input.index > definition.declarations.length)
    return {
      kind: "refused",
      refusal: {
        kind: "verification-index-out-of-range",
        total: definition.declarations.length,
      },
    };
  const journal = contractJournal(observed.journals, state.id).entries;
  const prepared = await prepareDelivery(
    input.scope,
    {
      contractId: state.id,
      coordinates: state.coordinates,
      recordedIntegrations: deliveryIntegrationSnapshots(journal),
    },
    {
      title: derivation.title,
      document: derivation.bytes,
      includeDirty: input.includeDirty,
      requireBranchesToBeUpToDate: input.requireBranchesToBeUpToDate,
      holdIntegration,
    },
  );
  if (prepared.kind === "refused") return prepared;
  return {
    kind: "prepared",
    checkpoint: { state, journal },
    definition,
    snapshot: prepared.data.integration.snapshot,
    changeId: prepared.data.integration.changeId,
  };
}

type HeldVerificationSnapshot = Awaited<ReturnType<typeof holdVerificationSnapshot>>;
type VerificationAdmissionRefusal =
  | ActiveContractRefusal
  | { kind: "verification-reuse" }
  | Extract<Retry, { reason: "publication-failed" }>
  | UnavailableCandidate;

function admitVerificationTestimony(
  input: VerifyOperationInput,
  at: string,
  data: AttestationData,
  { snapshot, cwd: anchor }: HeldVerificationSnapshot,
): Promise<ProtocolResult<VerificationAdmissionRefusal>> {
  return runBoundedAttempts<AttestationInput, AcceptedAdmission, VerificationAdmissionRefusal>(
    mintAttempts({ entryCount: 1 }),
    async () => ({
      kind: "prepared",
      prepared: { contractId: input.contractId, at, preparation: { kind: "prepared", data } },
    }),
    async (prepared, attempt) =>
      await admitIntent<AttestationInput, VerificationAdmissionRefusal>(
        input.channel,
        input.scope,
        prepared,
        decideAttestation,
        {
          attempt,
          ...(input.progress === undefined ? {} : { progress: input.progress }),
          prepareRefCompanion: async ({ journals }) => {
            const state = contractJournal(journals, input.contractId).state;
            const current = state?.attestations.findLast(
              ({ data: prior }) =>
                prior.gate === data.gate && prior.requirement === data.requirement && prior.subject === data.subject,
            );
            const reuse = current?.data.verdict === data.verdict && current.data.summary === data.summary;
            const result = await associateVerificationSnapshot(input.scope, input.contractId, snapshot, {
              anchor,
              reuse,
            });
            if (result.kind === "companion") return result;
            const refusal: VerificationAdmissionRefusal =
              result.kind === "associated"
                ? { kind: "verification-reuse" }
                : result.kind === "publication-failed"
                  ? { kind: "retry", reason: result.kind, diagnostic: result.diagnostic }
                  : result;
            return { kind: "refused", refusal };
          },
        },
      ),
  );
}

// eslint-disable-next-line max-lines-per-function, complexity -- Keep preparation, execution, admission, and retirement in order.
export async function verifyOperation(input: VerifyOperationInput): Promise<VerifyOperationResult> {
  let custody: HeldVerificationSnapshot | undefined;
  let materialize = materializeScratchCandidate;
  try {
    const prepared = await prepareVerification(input, async (snapshot) => {
      try {
        custody = await holdVerificationSnapshot(input.scope, snapshot);
      } catch (error) {
        // The existing materialization stop describes failure to acquire the snapshot as well.
        if (input.signal?.aborted && error instanceof ScratchMaterializationError) {
          input.progress?.recordVerification(input.contractId, snapshot, { leak: error.leak });
        }
        materialize = () => Promise.reject(error);
      }
    });
    if (prepared.kind === "refused") return prepared;
    const { snapshot, changeId, definition } = prepared;
    let checkpoint = prepared.checkpoint;
    const { state } = checkpoint;
    const checks: VerificationCheck[] = [];
    const subject = dependencyKeySet([
      { kind: "snapshot", value: snapshot },
      ...(input.verificationMode === "strict" ? [] : [{ kind: "change" as const, value: changeId }]),
      ...(state.targetRevision === undefined ? [] : [{ kind: "target" as const, value: state.targetRevision }]),
    ]);
    const selected = definition.declarations
      .map((declaration, offset) => ({ declaration, index: offset + 1 }))
      .filter(({ index }) => input.index === undefined || input.index === index);
    for (const { declaration, index } of selected) {
      if (input.signal?.aborted) {
        input.progress?.recordStop(executionStop(state.id, input.signal.reason, input.signal));
        break;
      }
      const requirement = verificationRequirement(declaration);
      const at = timestamp();
      const execution = await executeVerification({
        repository: input.scope,
        candidate: snapshot,
        contractId: state.id,
        declaration,
        requirement,
        index,
        total: definition.declarations.length,
        materializeScratchCandidate: materialize,
        projectSettings,
        observe: (observation) =>
          input.progress?.observe({ kind: "verification", contractId: state.id, snapshot, observation }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      input.progress?.recordVerification(state.id, snapshot, execution, { requirement, index });
      const coordinate = {
        index,
        requirement,
        ...(execution.leak?.path === undefined ? {} : { retainedPath: execution.leak.path }),
      };
      const { outcome } = execution;
      let check: VerificationCheck;
      if (outcome.kind !== "terminal") {
        const stop =
          outcome.kind === "environment-failure" && "name" in outcome
            ? { ...outcome, kind: "environment-hook-failure" as const }
            : outcome;
        check = { ...coordinate, status: "stopped", stop };
        checks.push(check);
        input.progress?.recordVerificationCheck(state.id, snapshot, check);
        break;
      }
      let admission: TerminalCheck["admission"] = "unrecorded";
      if (state.terms.gates.includes(VERIFIED)) {
        if (custody === undefined) throw new Error("terminal Verification requires a held snapshot");
        const result = await admitVerificationTestimony(
          input,
          at,
          {
            gate: VERIFIED,
            requirement,
            subject,
            verdict: outcome.verdict,
            ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
          },
          custody,
        ).catch((error: unknown) => {
          const stop = executionStop(state.id, error, input.signal);
          if (stop.reason !== "cancelled") throw error;
          input.progress?.recordStop(stop);
          return null;
        });
        if (result?.kind === "accepted") {
          checkpoint = { state: result.state, journal: result.journal };
          input.progress?.recordResidue(state.id, result);
          admission = "admitted";
        } else if (result?.kind === "refused") {
          const { refusal } = result;
          admission =
            refusal.kind === "verification-reuse"
              ? "reused"
              : refusal.kind === "candidate-unavailable" || refusal.kind === "retry"
                ? refusal
                : { kind: "refused", reason: refusal };
        } else {
          admission = result === null ? { kind: "cancelled" } : compactRetry(result);
        }
      }
      const terminal = { ...coordinate, admission };
      if (outcome.verdict === "satisfied") {
        check = { ...terminal, status: "satisfied" };
      } else {
        if (outcome.summary === undefined) throw new Error("unsatisfied terminal check requires its diagnosis");
        check = { ...terminal, status: "unsatisfied", summary: outcome.summary };
      }
      checks.push(check);
      input.progress?.recordVerificationCheck(state.id, snapshot, check);
      if (typeof check.admission !== "string") break;
    }
    return {
      kind: "accepted",
      ...(state.terms.gates.includes(VERIFIED) ? { checkpoint } : {}),
      value: {
        snapshot,
        checks,
        verdict:
          checks.length !== selected.length ||
          checks.length === 0 ||
          checks.some((check) => check.status === "stopped" || typeof check.admission !== "string")
            ? "incomplete"
            : checks.some((check) => check.status === "unsatisfied")
              ? "unsatisfied"
              : "satisfied",
      },
    };
  } finally {
    if (custody !== undefined) {
      const leak = await custody.dispose();
      if (leak !== null) input.progress?.recordVerification(input.contractId, custody.snapshot, { leak });
    }
  }
}
