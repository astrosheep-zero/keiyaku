import { worktreeChangeId } from "../git/integration.js";
import { captureTender } from "../git/tender.js";
import { worktreePath, type WorkspaceTree } from "../git/workspace.js";
import { observeContractsAt } from "../git/observe.js";
import { dependencyKeySet } from "../core/subject.js";
import { contractState, type ActiveContractRefusal } from "../core/facts/observation.js";
import { gate, type AttestationData } from "../core/facts/types.js";
import { singletonRequirement } from "../verification/declaration.js";
import { decideAttestation, type AttestationInput } from "../core/verbs/attestation.js";
import { admitIntent } from "./intent.js";
import { mintAttempts, type AcceptedAdmission } from "./attempt.js";
import { retryAttempts, spentPreparation } from "./run.js";
import { readPlaceRegister } from "../workspace-place.js";
import { timestamp, type MutationOperationInput } from "./operations.js";

const REVIEWED = gate("reviewed");
type ReviewPreparationRefusal =
  | Readonly<{ kind: "worktree-missing" }>
  | Readonly<{ kind: "dirty-submodules"; paths: readonly string[] }>;
type ReviewRefusal = ActiveContractRefusal | ReviewPreparationRefusal;
type ReviewOperationInput = MutationOperationInput &
  Readonly<{
    verdict: AttestationData["verdict"];
    summary?: string;
  }>;
export type ReviewAdmissionValue = Readonly<{
  verdict: AttestationData["verdict"];
  subject: AttestationData["subject"];
  worktreeChanges?: Readonly<{
    staged?: readonly string[];
    unstaged?: readonly string[];
    untracked?: readonly string[];
    unmergedPaths?: readonly string[];
  }>;
}>;

function reviewValue(tender: WorkspaceTree): Pick<ReviewAdmissionValue, "worktreeChanges"> {
  const {
    changes: { staged, unstaged, untracked },
    unmergedPaths,
  } = tender;
  const worktreeChanges = {
    ...(staged.length === 0 ? {} : { staged }),
    ...(unstaged.length === 0 ? {} : { unstaged }),
    ...(untracked.length === 0 ? {} : { untracked }),
    ...(unmergedPaths.length === 0 ? {} : { unmergedPaths }),
  };
  return staged.length + unstaged.length + untracked.length + unmergedPaths.length === 0 ? {} : { worktreeChanges };
}

export async function admitReviewOperation(input: ReviewOperationInput) {
  const { scope, channel, contractId, progress } = input;
  const initial = await observeContractsAt(scope, channel, [contractId]);
  const initialState = contractState(initial.decision, contractId);
  const place = initialState?.terminal === null ? (await readPlaceRegister(scope)).get(contractId) : undefined;
  const capture =
    initialState?.terminal === null
      ? await captureTender(scope, place === undefined ? undefined : worktreePath(scope, place))
      : undefined;
  const result = await retryAttempts<AcceptedAdmission & Readonly<{ value: ReviewAdmissionValue }>, ReviewRefusal>(
    mintAttempts({ entryCount: 1 }),
    async (attempt) => {
      const before = await observeContractsAt(scope, channel, [contractId]);
      const state = contractState(before.decision, contractId);
      let preparation: AttestationInput<ReviewPreparationRefusal>["preparation"];
      if (state?.terminal === null) {
        if (capture === undefined) return spentPreparation;
        if (capture.kind === "refused") preparation = capture;
        else if (capture.data.changes.submodules.length > 0) {
          preparation = {
            kind: "refused",
            refusal: { kind: "dirty-submodules", paths: capture.data.changes.submodules },
          };
        } else {
          const subject = dependencyKeySet([
            { kind: "document", value: state.terms.document.key },
            { kind: "change", value: await worktreeChangeId(scope, state, capture.data) },
          ]);
          preparation = {
            kind: "prepared",
            data: {
              gate: REVIEWED,
              requirement: singletonRequirement(REVIEWED),
              subject,
              verdict: input.verdict,
              ...(input.summary === undefined ? {} : { summary: input.summary }),
            },
          };
        }
      }
      const admitted = await admitIntent(
        channel,
        scope,
        { contractId, at: timestamp(), ...(preparation === undefined ? {} : { preparation }) },
        decideAttestation<ReviewPreparationRefusal>,
        { ...input, attempt, expectedHead: state?.head ?? null },
      );
      if (admitted.kind !== "accepted") return admitted;
      if (preparation?.kind !== "prepared" || capture?.kind !== "prepared")
        throw new Error("review admission lacks captured subject");
      return {
        ...admitted,
        value: { ...reviewValue(capture.data), verdict: input.verdict, subject: preparation.data.subject },
      };
    },
  );
  if (result.kind === "accepted") {
    progress?.recordResidue(contractId, result);
    return result;
  }
  if (result.kind === "refused") return result;
  return { kind: "retry" as const, reason: result };
}
