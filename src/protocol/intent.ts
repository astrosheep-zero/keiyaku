import type { ProtocolProgress } from "./progress.js";
import { observeContractsAt, type ContractReadView } from "../git/observe.js";
import type { GitDecodeChannel } from "../git/read-observation.js";
import type { GitRepository } from "../git/process.js";
import type { AttemptContext, DecideInput, OfferDecision } from "../core/decide.js";
import type { Offer } from "../core/facts/offer.js";
import type { ContractHead, ContractId } from "../core/facts/types.js";
import {
  privateStateSeatAttempt,
  preparationIsCurrent,
  preparationAssertions,
  spentPreparation,
  type CompanionDecorator,
  type RefPremise,
  type SpentPreparation,
  type ProtocolTerminal,
} from "./run.js";
import { admitDecidedOffer, type DecidedOfferResult, type PrepareRefCompanion } from "./attempt.js";

export type IntentAdmissionOptions<Refusal = never> = Readonly<{
  progress?: ProtocolProgress;
  observedContracts?: readonly ContractId[];
  decorateOffer?: CompanionDecorator;
  validateAdmission?: (observation: ContractReadView) => Refusal | undefined | Promise<Refusal | undefined>;
  prepareRefCompanion?: PrepareRefCompanion<Refusal>;
  observationSelection?: Parameters<typeof observeContractsAt>[3];
  expectedHead?: ContractHead | null;
  expectedRef?: RefPremise | undefined;
}>;

/** One admission carries both the attempt identity and the optional admission options. */
export type IntentAdmission<Refusal = never> = IntentAdmissionOptions<Refusal> & Readonly<{ attempt: AttemptContext }>;

type IntentScope = Readonly<{ scope: GitRepository; channel: GitDecodeChannel; contractId: ContractId }>;

/** Observe and reprove a prepared premise under custody, with one publication path for every verb. */
export function withIntentSeat<Refusal, Result extends Readonly<{ kind: string }>>(
  { scope, channel, contractId }: IntentScope,
  options: IntentAdmission<Refusal>,
  run: (
    observation: ContractReadView,
    publish: (offer: Offer) => Promise<DecidedOfferResult<Refusal>>,
  ) => Promise<Result>,
): Promise<Result | SpentPreparation | ProtocolTerminal> {
  const { expectedHead, expectedRef, attempt } = options;
  return privateStateSeatAttempt<Result | SpentPreparation>(scope, async (seat) => {
    const observation = await observeContractsAt(
      scope,
      channel,
      options.observedContracts ?? [contractId],
      options.observationSelection,
    );
    if (
      expectedHead !== undefined &&
      !(await preparationIsCurrent(scope, observation, contractId, expectedHead, expectedRef))
    )
      return spentPreparation;
    return run(observation, async (offer) => {
      const companions = await options.decorateOffer?.({ repository: scope, observation, contractId, offer });
      return admitDecidedOffer({
        ...options,
        scope,
        channel,
        contractId,
        seat,
        observation,
        attempt,
        offer: companions?.length ? { ...offer, companions: [...(offer.companions ?? []), ...companions] } : offer,
        assertions: preparationAssertions(expectedRef),
      });
    });
  });
}

export function admitIntent<Input extends Readonly<{ contractId: ContractId }>, Refusal>(
  channel: GitDecodeChannel,
  scope: GitRepository,
  input: Input,
  decide: (input: DecideInput<Input>) => OfferDecision<Refusal>,
  admission: IntentAdmission<Refusal>,
): Promise<DecidedOfferResult<Refusal> | ProtocolTerminal> {
  return withIntentSeat({ channel, scope, contractId: input.contractId }, admission, async (observation, publish) => {
    const decision = decide({ input, observation: observation.decision, attempt: admission.attempt });
    return decision.kind === "refused" ? decision : publish(decision.offer);
  });
}
