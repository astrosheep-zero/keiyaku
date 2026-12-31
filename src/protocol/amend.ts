import {
  contractJournal,
  observeContractsAt,
  selectExplicitTarget,
  type BindTargetSelection,
  type CollectContracts,
} from "../git/observe.js";
import type { AttemptContext } from "../core/decide.js";
import { contractState } from "../core/facts/observation.js";
import { sameTarget, type ContractId, type ContractTerms, type ContractTarget } from "../core/facts/types.js";
import { readRef } from "../git/repository.js";
import { resolveContractTarget, targetRef, type TargetWorkspaceRefusal } from "../git/target.js";
import { gitObjectIdForSnapshot } from "../git/identity.js";
import { acquireTargetPlacementFence } from "../git/target-placement.js";
import { decideAmend, type AmendEdit, type AmendRefusal } from "../core/verbs/amend.js";
import {
  VERIFIED,
  type VerificationDeclarationPreparation,
  type VerificationDeclarationRefusal,
} from "../verification/declaration.js";
import { mintAttempts, type AcceptedAdmission } from "./attempt.js";
import { withIntentSeat } from "./intent.js";
import { retryAttempts, type ObservedRef, type ProtocolResult, type SpentPreparation } from "./run.js";
import { timestamp, type MutationOperationInput } from "./operations.js";

type AmendOperationInput = MutationOperationInput &
  Readonly<{
    source?: ContractTerms;
    target?: string | null;
    deriveAmendment?: (source: ContractTerms) => Readonly<{
      terms: ContractTerms;
      verification: VerificationDeclarationPreparation;
    }>;
  }>;

/** No target selection and no document derivation is one amendment that requests no change. */
function requestsEdit(input: AmendOperationInput): boolean {
  return input.target !== undefined || input.deriveAmendment !== undefined;
}

type Amendment = Readonly<{ source: ContractTerms; target?: ContractTarget | null }> &
  ReturnType<NonNullable<AmendOperationInput["deriveAmendment"]>>;
type TargetInputRefusal = Readonly<{ kind: "invalid-target" | "target-missing" }> | TargetWorkspaceRefusal;
type AmendmentRefusal = AmendRefusal | VerificationDeclarationRefusal | TargetInputRefusal;

/** An amendment either admits terms or answers that the Contract already stands as asked. */
type AmendFinal = (AcceptedAdmission & Readonly<{ value: Amendment }>) | Readonly<{ kind: "unchanged" }>;
type AmendAdmission = AmendFinal | Exclude<ProtocolResult<AmendmentRefusal>, AcceptedAdmission>;
/** Empty intent keeps the owner's existence and terminal judgment and admits nothing. */
async function unchangedAmend(input: AmendOperationInput): Promise<AmendAdmission> {
  const observation = await observeContractsAt(input.scope, input.channel, [input.contractId]);
  const decision = decideAmend<never>({
    input: { contractId: input.contractId, at: timestamp() },
    attempt: { entryUlids: [] },
    observation: observation.decision,
  });
  return decision.kind === "offer" ? { kind: "unchanged" } : decision;
}

type AmendTargetSelection = Extract<BindTargetSelection, { kind: "explicit" | "contract" | "targetless" }>;

async function prepareAmendmentAt(
  input: AmendOperationInput,
  selection: AmendTargetSelection | undefined,
  amendment: Amendment,
  currentTarget: ContractTarget | undefined,
) {
  let target: ContractTarget | null | undefined;
  let expectedRef: ObservedRef | undefined;
  let refusal: TargetInputRefusal | VerificationDeclarationRefusal | undefined;
  if (selection?.kind === "targetless") {
    target = null;
  } else if (selection?.kind === "contract") {
    const resolved = await resolveContractTarget(input.scope, selection.contractId);
    if (resolved.kind === "refused") refusal = resolved.refusal;
    else {
      target = resolved.target;
      expectedRef = { ref: targetRef(target), oid: gitObjectIdForSnapshot(resolved.head) };
    }
  } else if (selection?.kind === "explicit") {
    expectedRef = { ref: selection.target, oid: await readRef(input.scope, selection.target) };
    if (expectedRef.oid === null) refusal = { kind: "target-missing" };
    else target = selection.target;
  }
  if (amendment.verification.kind === "refused" && amendment.terms.gates.includes(VERIFIED)) {
    refusal ??= amendment.verification.refusal;
  }
  const replacement: ContractTarget | null | undefined =
    target === null
      ? currentTarget === undefined
        ? undefined
        : null
      : sameTarget(currentTarget, target)
        ? undefined
        : target;
  const preparation: AmendEdit<AmendmentRefusal>["preparation"] =
    refusal !== undefined
      ? { kind: "refused", refusal }
      : {
          kind: "prepared",
          data: { ...amendment.terms, ...(replacement === undefined ? {} : { target: replacement }) },
        };
  return { target, replacement, expectedRef, preparation };
}

async function extendTargetClosure(collect: CollectContracts, seed: ContractId): Promise<void> {
  const visited = new Set<ContractId>();
  let id: ContractId | undefined = seed;
  while (id !== undefined && !visited.has(id)) {
    visited.add(id);
    const target: ContractTarget | undefined = contractJournal(await collect([id]), id).state?.coordinates.target;
    id = typeof target === "object" ? target.contractId : undefined;
  }
}

async function extendPrerequisiteClosure(collect: CollectContracts, seeds: readonly ContractId[]): Promise<void> {
  const visited = new Set<ContractId>();
  let pending = [...seeds];
  while (pending.length > 0) {
    const batch = [...new Set(pending.filter((id) => !visited.has(id)))];
    pending = [];
    if (batch.length === 0) break;
    const journals = await collect(batch);
    for (const id of batch) {
      visited.add(id);
      pending.push(...(contractJournal(journals, id).state?.terms.after ?? []));
    }
  }
}

async function attemptAmendment(
  input: AmendOperationInput,
  selection: AmendTargetSelection | undefined,
  attempt: AttemptContext,
): Promise<AmendAdmission | SpentPreparation> {
  const { scope, channel, contractId } = input;
  const targetContract = selection?.kind === "contract" ? selection.contractId : undefined;
  const before = await observeContractsAt(scope, channel, [contractId]);
  const state = contractState(before.decision, contractId);
  const source = input.source ?? state?.terms;
  const amendment =
    source === undefined || input.deriveAmendment === undefined
      ? undefined
      : { source, ...input.deriveAmendment(source) };
  const prepared =
    amendment === undefined
      ? undefined
      : await prepareAmendmentAt(input, selection, amendment, state?.coordinates.target);
  const edit =
    prepared === undefined || source === undefined
      ? undefined
      : {
          source,
          preparation: prepared.preparation,
          ...(targetContract === undefined ? {} : { targetContract }),
        };
  return withIntentSeat<AmendmentRefusal, AmendAdmission | SpentPreparation>(
    input,
    {
      ...input,
      attempt,
      expectedHead: state?.head ?? null,
      expectedRef: prepared?.expectedRef,
      observationSelection: {
        expand: async (journals, collect) => {
          const fresh = contractJournal(journals, contractId).state;
          await extendPrerequisiteClosure(collect, [...(fresh?.terms.after ?? []), ...(amendment?.terms.after ?? [])]);
          if (targetContract !== undefined) await extendTargetClosure(collect, targetContract);
        },
      },
    },
    async ({ decision: observation }, publish) => {
      const decision = decideAmend({
        input: { contractId, at: timestamp(), ...(edit === undefined ? {} : { edit }) },
        attempt,
        observation,
      });
      if (decision.kind !== "offer") return decision;
      if (amendment === undefined || prepared === undefined) throw new Error("offered amendment lacks prepared terms");
      const { target, replacement } = prepared;
      if (target != null && typeof target !== "string") {
        const resolved = await resolveContractTarget(scope, target.contractId, target);
        if (resolved.kind === "refused") return resolved;
      }
      const admission = await publish(decision.offer);
      return admission.kind !== "accepted"
        ? admission
        : {
            ...admission,
            value: { ...amendment, ...(replacement === undefined ? {} : { target: replacement }) },
          };
    },
  );
}

export async function amendOperation(input: AmendOperationInput): Promise<AmendAdmission> {
  if (!requestsEdit(input)) return await unchangedAmend(input);
  const selection: AmendTargetSelection | null | undefined =
    input.target === undefined
      ? undefined
      : input.target === null
        ? { kind: "targetless" }
        : await selectExplicitTarget(input.scope, input.target);
  if (selection === null) return { kind: "refused", refusal: { kind: "invalid-target" } };
  const { scope, contractId } = input;
  const targetContract = selection?.kind === "contract" ? selection.contractId : undefined;
  const incoming = targetContract === undefined ? undefined : await acquireTargetPlacementFence(scope, targetContract);
  try {
    const result = await retryAttempts<AmendFinal, AmendmentRefusal>(mintAttempts({ entryCount: 1 }), (attempt) =>
      attemptAmendment(input, selection, attempt),
    );
    if (result.kind === "accepted") input.progress?.recordResidue(contractId, result);
    return result;
  } finally {
    incoming?.close();
  }
}
