/** @architectureCompositionRoot */
import { renderContractDocument } from "../contract-guidance.js";
import { formatZodError } from "../errors.js";
import { type ContractId, type ContractState, type ContractTerms, type JournalEntry } from "../core/facts/types.js";
import { observeDispatchesAt, type Dispatch } from "../dispatch/index.js";
import { contractJournal, observeContractJournals } from "../git/observe.js";
import {
  withGitDecodeChannel,
  withGitReadObservation,
  type GitDecodeChannel,
  type GitReadObservation,
} from "../git/read-observation.js";
import {
  deliveryOperation,
  stateOperation,
  type RepositoryScope,
  withScopeAbortSignal,
  type DocumentDerivation,
} from "../protocol/operations.js";
import {
  errorCategory,
  readContractValue,
  validated,
  KeiyakuError,
  project,
  type ContractVerb,
  type InvocationFailure,
} from "./outcome.js";
import {
  callerContractId,
  optionalBoolean,
  requireInput,
  amendInputSchema,
  contractTerms,
  documentDerivation,
  normalizedList,
  optionalNonblank,
  optionalSignal,
  requireMarkdown,
} from "./input.js";
import {
  type AbandonOutcome,
  type AmendOutcome,
  type ArcOutcome,
  type Delivery,
  type DeliveryPreviewInput,
  type DeliveryPreviewOutcome,
  type DeliverOutcome,
  type MutationObservation,
  type ReviewOutcome,
  type VerifyOutcome,
} from "./contract-outcomes.js";
import {
  type LocalContractCompositionCapture,
  derivedContractPolicy,
  derivedFreshness,
  derivedGates,
  derivedHooks,
  derivedVerificationMode,
  gateNames,
} from "./contract-settings.js";
import {
  type AmendHistoryChanges,
  type AbandonInput,
  type AmendInput,
  type ArcInput,
  contractHistoryInputSchema,
  type ContractDispatchRow,
  type ContractHistory,
  type ContractHistoryEvent,
  type ContractHistoryInput,
  type ContractJournalRow,
  type DeliverInput,
  type Gate,
  type ReviewInput,
  type VerifyInput,
} from "./contract-types.js";
import { lineDiffStat, selectHistoryPage, type HistoryCursor } from "../history.js";
import { parseToAST } from "../markdown/parse.js";
import { indexDocument, indexedHeadings, normalizeTitle, sectionContent } from "../markdown/query.js";
import { admitDeliveryOperation } from "../protocol/deliver.js";
import { compactDelivery } from "../protocol/result-leaves.js";
import {
  validateContractWaitHandle,
  waitContractLocal,
  type ContractWaitOptions,
  type ContractWaitResult,
} from "./contract-wait.js";
import { targetName } from "../core/facts/types.js";
import { prepareAmendDocument } from "../document/amend.js";
import { decodeArcDocument } from "../document/arc.js";
import { decodeContractDocument } from "../document/decode.js";
import { abandonOperation } from "../protocol/abandon.js";
import { amendOperation } from "../protocol/amend.js";
import { arcOperation } from "../protocol/arc.js";
import { previewDeliveryOperation } from "../protocol/delivery-preview.js";
import { completeCandidate, readPlacementDiffStat } from "../protocol/completion.js";
import { type ExecutionObserver } from "../protocol/execution-observation.js";
import type { ContractCheckpoint } from "../protocol/progress.js";
import { admitReviewOperation } from "../protocol/review.js";
import { verifyOperation } from "../protocol/verify.js";
import { releaseDebtHolder, releaseDebtHolderWithFence, debtHolderObservationSelection } from "../settlement/holder.js";
import { continueDeliveredDependents } from "./continuation.js";
import { InvocationAccumulator } from "./invocation.js";
import { reconcileAffectedContracts } from "./reconcile.js";
import { broadRegionWarning, observeRegion } from "./region.js";
import { compactReason, compactRetry } from "../protocol/result-reasons.js";
import { readContractObservationAt, type ContractObservation } from "../protocol/read/status.js";
import { VERIFIED, verificationPositions } from "../verification/declaration.js";

/** An amendment's library conclusion: admitted terms, or the fact that no change was requested. */
type AmendConclusion = AmendOutcome | Readonly<{ kind: "unchanged"; contractId: ContractId }>;

export type Guidance = Readonly<{ kind: "present"; guidance: string }> | Readonly<{ kind: "missing"; id: ContractId }>;

const KEIYAKU_HANDLE = Symbol("Kei handle");

type HandleSeat = Readonly<{ id: ContractId; scope: RepositoryScope }>;
const KEIYAKU_SEATS = new WeakMap<object, HandleSeat>();

export class Kei {
  readonly id: ContractId;
  readonly #scope: RepositoryScope;
  readonly #composition: LocalContractCompositionCapture;

  private constructor(
    token: typeof KEIYAKU_HANDLE,
    id: ContractId,
    scope: RepositoryScope,
    composition: LocalContractCompositionCapture,
  ) {
    if (token !== KEIYAKU_HANDLE) throw new TypeError("Kei handles are created by Keis.of");
    this.id = id;
    this.#scope = scope;
    this.#composition = composition;
    Object.defineProperty(this, "id", { value: id, enumerable: false });
    KEIYAKU_SEATS.set(this, { id, scope });
    Object.freeze(this);
  }

  /** The handle's one durable identity; everything else is process-local custody. */
  toJSON(): Readonly<{ contract: ContractId }> {
    return { contract: this.id };
  }

  async observe(): Promise<ContractObservation> {
    return await readContractValue(() =>
      withGitDecodeChannel(this.#scope, (channel) => readContractObservationAt(this.#scope, channel, this.id)),
    );
  }

  async state(): Promise<ContractState | null> {
    return await readContractValue(() =>
      withGitDecodeChannel(this.#scope, (channel) =>
        stateOperation({ scope: this.#scope, channel, contractId: this.id }),
      ),
    );
  }

  async wait(input?: ContractWaitOptions): Promise<ContractWaitResult> {
    return await waitContractLocal(validateContractWaitHandle(this.#scope, this.id, input));
  }

  async history(input?: ContractHistoryInput): Promise<ContractHistory> {
    const request = historyRequest(input);
    return await readContractValue(() =>
      withGitDecodeChannel(this.#scope, (channel) =>
        withGitReadObservation(this.#scope, channel, async (observation) => {
          const record = contractJournal(await observeContractJournals(observation, [this.id]), this.id);
          if (record.state === null) return { kind: "contract-missing", contractId: this.id };
          const journal: ObservedJournal = {
            entries: record.entries,
            addresses: new Map(record.entries.map((entry, index) => [entry.entry, String(index + 1)])),
          };
          if ("item" in request) {
            const position = Number(request.item);
            if (position > journal.entries.length) return { kind: "contract-unknown-history", contractId: this.id };
            const { event, previousDocument } = projectJournalRows(journal, [position])[0]!;
            return {
              kind: "contract-exact",
              contractId: this.id,
              event,
              ...(previousDocument === undefined ? {} : { previousDocument }),
            };
          }
          return await journalPage(observation, this.#scope, this.id, journal, request);
        }),
      ),
    );
  }

  async guidance(): Promise<Guidance> {
    return await readContractValue(() =>
      withGitDecodeChannel(this.#scope, async (channel) => {
        const state = await stateOperation({ scope: this.#scope, channel, contractId: this.id });
        return state === null
          ? { kind: "missing", id: this.id }
          : { kind: "present", guidance: renderContractDocument(state) };
      }),
    );
  }

  async delivery(): Promise<Delivery | null> {
    const delivery = await readContractValue(() =>
      withGitDecodeChannel(this.#scope, (channel) =>
        deliveryOperation({ scope: this.#scope, channel, contractId: this.id }),
      ),
    );
    return delivery === null ? null : compactDelivery(delivery);
  }

  private amendInput(input: AmendInput) {
    return validated(() => {
      const parsed = amendInputSchema.safeParse(input);
      if (!parsed.success)
        throw new KeiyakuError("invalid-input", formatZodError(parsed.error), { cause: parsed.error });
      const values = parsed.data;
      const derived = values.gates === undefined ? undefined : derivedGates(this.#composition, gateNames(values.gates));
      return {
        edits: values.edits,
        target: values.target,
        gates: derived,
        prerequisites: values.after === undefined ? undefined : normalizedList(values.after, "after", callerContractId),
      };
    });
  }
  async amend(input: AmendInput): Promise<AmendOutcome> {
    const { edits, target, gates, prerequisites } = this.amendInput(input);
    const hooks = derivedHooks(this.#composition);
    const requestsChange =
      edits !== undefined || target !== undefined || gates !== undefined || prerequisites !== undefined;
    const amendmentPlan = edits === undefined ? undefined : validated(() => prepareAmendDocument(edits));
    let changedSections: ReadonlySet<string> | undefined;
    let amendedRegion: readonly string[] | undefined;
    const concluded = await this.#local<AmendConclusion>("amend", async (accumulator, channel, scope) => {
      const admission = await amendOperation({
        scope,
        channel,
        contractId: this.id,
        progress: accumulator,
        ...(target === undefined ? {} : { target }),
        ...(requestsChange
          ? {
              deriveAmendment: (source: ContractTerms) => {
                const current = persistedDocument(source.document.bytes);
                const amendment = amendmentPlan === undefined ? undefined : validated(() => amendmentPlan(current));
                const amended = amendment === undefined ? current : amendment.document;
                changedSections = amendment?.changedSections;
                amendedRegion = changedSections?.has("region") ? amended.region : undefined;
                const terms = contractTerms(amended, gates ?? source.gates, prerequisites ?? source.after);
                return { terms, verification: documentDerivation(amended).verification };
              },
            }
          : {}),
      });
      // No requested change is the same answer as before: an accepted amendment that changed nothing.
      if (admission.kind === "unchanged") return { kind: "unchanged", contractId: this.id };
      if (admission.kind === "refused") {
        const { refusal } = admission;
        return {
          kind: "refused",
          contractId: this.id,
          reason: refusal.kind === "target-workspace-unavailable" ? compactReason(refusal) : refusal,
        };
      }
      if (admission.kind !== "accepted") return { contractId: this.id, ...compactRetry(admission) };
      const changes = [...(changedSections ?? []), ...changedAmendTerms(admission.value.source, admission.value.terms)];
      const regionWarning = amendedRegion === undefined ? undefined : broadRegionWarning(amendedRegion);
      if (regionWarning !== undefined) accumulator.recordWarning(this.id, regionWarning);
      const { overlapError, ...region } =
        amendedRegion === undefined ? {} : await observeRegion(scope, channel, this.id, amendedRegion);
      if (overlapError !== undefined) accumulator.recordWarning(this.id, `Region overlap unavailable: ${overlapError}`);
      await reconcileAffectedContracts(accumulator, this.id, scope, channel, hooks);
      return {
        kind: "accepted",
        contractId: this.id,
        ...(changes.length === 0 ? {} : { changes }),
        ...(admission.value.target === undefined
          ? {}
          : { target: admission.value.target === null ? null : targetName(admission.value.target) }),
        ...region,
      };
    });
    return concluded.kind === "unchanged" ? { kind: "accepted", contractId: this.id } : concluded;
  }

  /** One promise with an optional observation callback; observation never delays custody. */
  async deliver(input?: DeliverInput, options?: MutationObservation): Promise<DeliverOutcome> {
    const values = validated(() => normalizeDeliverInput(input));
    const observer = validated(() => observationOptions(options));
    const { hooks, requireBranchesToBeUpToDate } = derivedContractPolicy(this.#composition);
    return await this.#local(
      "deliver",
      async (accumulator, localChannel, scope): Promise<DeliverOutcome> => {
        scope.signal?.throwIfAborted();
        const outcome = await admitDeliveryOperation({
          scope,
          channel: localChannel,
          contractId: this.id,
          progress: accumulator,
          ...(scope.signal === undefined ? {} : { signal: scope.signal }),
          ...(values.message === undefined ? {} : { message: values.message }),
          includeDirty: values.includeDirty,
          materializeConflict: values.materializeConflict,
          overwrite: values.overwrite,
          requireBranchesToBeUpToDate,
          deriveDocument: derivedDocument,
        });
        if (outcome.kind === "integration-conflict-materialized")
          return {
            kind: "handoff",
            contractId: this.id,
            worktreePath: outcome.workspace.path,
            targetHead: outcome.targetHead,
            conflictPaths: outcome.conflictPaths,
            handoffBase: outcome.handoffBase,
          };
        if (outcome.kind === "refused") {
          const { refusal } = outcome;
          const reason =
            refusal.kind === "target-workspace-unavailable" || refusal.kind === "integration-failed"
              ? compactReason(refusal)
              : refusal;
          return { kind: "refused", contractId: this.id, reason };
        }
        if (outcome.kind !== "accepted") return { contractId: this.id, ...compactRetry(outcome.reason) };
        const { value } = outcome;
        const { integration, tail } = await advanceAndContinue(accumulator, scope, localChannel, outcome);
        await reconcileAffectedContracts(accumulator, this.id, scope, localChannel, hooks);
        return {
          kind: "accepted",
          contractId: this.id,
          ...value,
          integration: integration ?? value.integration,
          ...tail,
        };
      },
      values.signal,
      observer,
    );
  }

  async verify(input?: VerifyInput, options?: MutationObservation): Promise<VerifyOutcome> {
    const values = validated(() =>
      input === undefined ? undefined : requireInput(input, "verify input", ["index", "includeDirty", "signal"]),
    );
    const index = validated(() => {
      if (values?.index === undefined) return undefined;
      if (typeof values.index !== "number" || !Number.isSafeInteger(values.index) || values.index < 1)
        throw new KeiyakuError("invalid-input", "verification index must be a positive safe integer");
      return values.index;
    });
    const includeDirty = validated(() => optionalBoolean(values?.includeDirty, "includeDirty") ?? false);
    const signal = validated(() => optionalSignal(values?.signal));
    const observer = validated(() => observationOptions(options));
    const { hooks, requireBranchesToBeUpToDate } = derivedContractPolicy(this.#composition);
    const verificationMode = derivedVerificationMode(this.#composition);
    return await this.#local(
      "verify",
      async (accumulator, localChannel, scope): Promise<VerifyOutcome> => {
        const outcome = await verifyOperation({
          scope,
          channel: localChannel,
          contractId: this.id,
          progress: accumulator,
          deriveDocument: derivedDocument,
          includeDirty,
          requireBranchesToBeUpToDate,
          verificationMode,
          ...(index === undefined ? {} : { index }),
          ...(scope.signal === undefined ? {} : { signal: scope.signal }),
        });
        if (outcome.kind === "refused") {
          const { refusal } = outcome;
          const reason =
            refusal.kind === "target-workspace-unavailable" || refusal.kind === "integration-failed"
              ? compactReason(refusal)
              : refusal;
          return { kind: "refused", contractId: this.id, reason };
        }
        const trailing =
          scope.signal?.aborted || outcome.checkpoint === undefined
            ? undefined
            : await advanceAndContinue(accumulator, scope, localChannel, outcome.checkpoint);
        if (outcome.checkpoint !== undefined)
          await reconcileAffectedContracts(accumulator, this.id, scope, localChannel, hooks);
        return { kind: "accepted", contractId: this.id, ...outcome.value, ...trailing?.tail };
      },
      signal,
      observer,
    );
  }

  async review(input: ReviewInput, options?: MutationObservation): Promise<ReviewOutcome> {
    const values = validated(() => requireInput(input, "review input", ["verdict", "summary", "signal"]));
    const verdict = values.verdict;
    if (verdict !== "satisfied" && verdict !== "unsatisfied")
      throw new KeiyakuError("invalid-input", "verdict must be satisfied or unsatisfied", {
        cause: new TypeError("verdict must be satisfied or unsatisfied"),
      });
    const summary = validated(() => {
      const value = optionalNonblank(values.summary, "review summary");
      if (value === undefined) throw new KeiyakuError("invalid-input", "review summary is required");
      return value;
    });
    const signal = validated(() => optionalSignal(values.signal));
    const observer = validated(() => observationOptions(options));
    const hooks = derivedHooks(this.#composition);
    return await this.#local(
      "review",
      async (accumulator, localChannel, scope): Promise<ReviewOutcome> => {
        scope.signal?.throwIfAborted();
        const outcome = await admitReviewOperation({
          scope,
          channel: localChannel,
          contractId: this.id,
          progress: accumulator,
          ...(scope.signal === undefined ? {} : { signal: scope.signal }),
          verdict,
          summary,
        });
        if (outcome.kind === "refused") return { kind: "refused", contractId: this.id, reason: outcome.refusal };
        if (outcome.kind !== "accepted") return { contractId: this.id, ...compactRetry(outcome.reason) };
        const trailing =
          verdict === "satisfied" ? await advanceAndContinue(accumulator, scope, localChannel, outcome) : undefined;
        await reconcileAffectedContracts(accumulator, this.id, scope, localChannel, hooks);
        return { kind: "accepted", contractId: this.id, ...outcome.value, ...trailing?.tail };
      },
      signal,
      observer,
    );
  }

  async abandon(input?: AbandonInput): Promise<AbandonOutcome> {
    const note = validated(() => {
      const values = input === undefined ? undefined : requireInput(input, "abandon input", ["note"]);
      return optionalNonblank(values?.note, "abandon note");
    });
    const hooks = derivedHooks(this.#composition);
    return await this.#local("abandon", async (accumulator, channel, scope): Promise<AbandonOutcome> => {
      const admission = await releaseDebtHolderWithFence(
        scope,
        channel,
        this.id,
        () =>
          abandonOperation({
            scope,
            channel,
            contractId: this.id,
            ...(note === undefined ? {} : { note }),
            observationSelection: debtHolderObservationSelection(),
            progress: accumulator,
            decorateOffer: async ({ observation, contractId: owner }) => {
              const companion = await releaseDebtHolder(channel, observation.epoch, owner);
              return companion === null ? [] : [companion];
            },
          }),
        (diagnostic) => accumulator.recordWarning(this.id, diagnostic),
      );
      if (admission.kind !== "accepted")
        return admission.kind === "refused"
          ? { kind: "refused", contractId: this.id, reason: admission.refusal }
          : { contractId: this.id, ...compactRetry(admission) };
      await reconcileAffectedContracts(accumulator, this.id, scope, channel, hooks);
      return { kind: "accepted", contractId: this.id };
    });
  }

  async arc(input: ArcInput): Promise<ArcOutcome> {
    const chapter = validated(() => {
      const values = requireInput(input, "arc input", ["body"]);
      return decodeArcDocument(requireMarkdown(values.body, "body"));
    });
    const hooks = derivedHooks(this.#composition);
    return await this.#local("arc", async (accumulator, channel, scope): Promise<ArcOutcome> => {
      const admission = await arcOperation({
        scope,
        channel,
        contractId: this.id,
        chapter,
        progress: accumulator,
      });
      if (admission.kind !== "accepted")
        return admission.kind === "refused"
          ? { kind: "refused", contractId: this.id, reason: admission.refusal }
          : { contractId: this.id, ...compactRetry(admission) };
      const arc = accumulator.firstFact("arc");
      if (arc?.contract !== this.id) throw new Error("arc receipt requires its admitted sequence");
      await reconcileAffectedContracts(accumulator, this.id, scope, channel, hooks);
      return { kind: "accepted", contractId: this.id, chapter: arc.data.seq };
    });
  }

  async previewDelivery(input?: DeliveryPreviewInput, options?: MutationObservation): Promise<DeliveryPreviewOutcome> {
    const values = validated(() =>
      input === undefined
        ? undefined
        : requireInput(input, "delivery preview input", ["includeDirty", "showDiff", "signal"]),
    );
    const includeDirty = validated(() => optionalBoolean(values?.includeDirty, "includeDirty") ?? false);
    const showDiff = validated(() => optionalBoolean(values?.showDiff, "showDiff") ?? false);
    const signal = validated(() => optionalSignal(values?.signal));
    const observer = validated(() => observationOptions(options));
    const requireBranchesToBeUpToDate = derivedFreshness(this.#composition);
    return await this.#local(
      "deliver-preview",
      (_accumulator, channel, scope) =>
        previewDeliveryOperation({
          scope,
          channel,
          contractId: this.id,
          deriveDocument: derivedDocument,
          includeDirty,
          showDiff,
          requireBranchesToBeUpToDate,
        }),
      signal,
      observer,
    );
  }

  async #local<Answer extends Readonly<{ kind: string; contractId?: ContractId }>>(
    operation: ContractVerb,
    run: (accumulator: InvocationAccumulator, channel: GitDecodeChannel, scope: RepositoryScope) => Promise<Answer>,
    signal?: AbortSignal,
    observer?: ExecutionObserver,
  ): Promise<Answer> {
    const accumulator = new InvocationAccumulator(observer);
    const scope = withScopeAbortSignal(this.#scope, signal);
    return await invokeContract(
      operation,
      scope,
      accumulator,
      { composition: this.#composition, id: this.id },
      (channel) => run(accumulator, channel, scope),
    );
  }
}

/** Finish the owned observation before returning the direct answer or attaching confirmed evidence. */
export async function invokeContract<Answer extends Readonly<{ kind: string; contractId?: ContractId }>>(
  operation: ContractVerb,
  scope: RepositoryScope,
  accumulator: InvocationAccumulator,
  { composition, id }: Readonly<{ composition: LocalContractCompositionCapture; id?: ContractId }>,
  run: (channel: GitDecodeChannel) => Promise<Answer>,
): Promise<Answer> {
  let answer: Answer | InvocationFailure;
  try {
    answer = await withGitDecodeChannel(scope, async (channel) => {
      const result = await run(channel);
      if (
        result.kind === "accepted" &&
        (result.contractId === undefined ||
          (operation !== "verify" && accumulator.head(result.contractId) === undefined))
      )
        throw new Error("missing leading admission receipt");
      return result;
    });
  } catch (error) {
    const contract = id ?? accumulator.firstFact("bind")?.contract;
    answer = { kind: "failed", ...(contract === undefined ? {} : { contract }), error };
  }
  const snapshot = accumulator.snapshot();
  if (composition.onAdmittedFacts !== undefined) {
    const { facts } = snapshot;
    if (facts.length > 0) await composition.onAdmittedFacts(operation, facts);
  }
  const result = project(snapshot, answer, scope.signal);
  if (result.kind === "failed") throw result.error;
  return result.outcome;
}

function historyTarget(target: ContractState["coordinates"]["target"]) {
  if (target === undefined) return {};
  if (typeof target === "string") return { target };
  return {
    target: { kind: "contract" as const, contractId: target.contractId },
    targetIncarnation: target.worktree,
  };
}

type ObservedJournal = Readonly<{
  entries: readonly JournalEntry[];
  addresses: ReadonlyMap<string, string>;
}>;

/** One exact address or one page window; the family's schema rejects contradictory intent. */
function historyRequest(input: ContractHistoryInput | undefined) {
  const parsed = contractHistoryInputSchema.safeParse(
    input === undefined ? {} : requireInput(input, "Contract history input"),
  );
  if (!parsed.success) throw new KeiyakuError("invalid-input", formatZodError(parsed.error), { cause: parsed.error });
  return parsed.data;
}

type HistoryVerification = Readonly<{ positions: ReturnType<typeof verificationPositions>; count: number }>;
type HistoryEntryContext = {
  activeTerms: ContractTerms | undefined;
  activeTarget: ContractState["coordinates"]["target"];
  verificationByDocument: Map<ContractTerms["document"]["key"], HistoryVerification | null>;
};

function historyHeadingTitle(node: ReturnType<typeof indexedHeadings>[number]): string {
  return (node.type === "section" ? node.title : node.text).trim();
}

function historyDocumentSections(markdown: string): Readonly<{
  title?: string;
  sections: ReadonlyMap<string, Readonly<{ label: string; content: string }>>;
}> {
  const ast = parseToAST(markdown);
  const indexed = indexDocument(ast);
  const titleHeading = indexedHeadings(indexed, { level: 1 })[0];
  const sections = new Map<string, Readonly<{ label: string; content: string }>>();
  for (const heading of indexedHeadings(indexed, { level: 2 })) {
    const label = historyHeadingTitle(heading);
    const key = normalizeTitle(label);
    if (!sections.has(key)) {
      sections.set(key, {
        label,
        content: heading.type === "section" ? sectionContent(ast, heading).trim() : "",
      });
    }
  }
  return { ...(titleHeading === undefined ? {} : { title: historyHeadingTitle(titleHeading) }), sections };
}

function changedHistorySections(before: string, after: string): readonly string[] {
  if (before === after) return [];
  const prev = historyDocumentSections(before);
  const next = historyDocumentSections(after);
  const changed: string[] = [];
  if (prev.title !== next.title) changed.push("title");
  const keys = new Set([...prev.sections.keys(), ...next.sections.keys()]);
  for (const key of keys) {
    const prevSec = prev.sections.get(key);
    const nextSec = next.sections.get(key);
    if (prevSec?.content !== nextSec?.content) {
      changed.push(nextSec?.label ?? prevSec?.label ?? key);
    }
  }
  return changed.length === 0 ? ["document"] : changed;
}

function sameHistoryTarget(
  left: ContractState["coordinates"]["target"],
  right: ContractState["coordinates"]["target"],
): boolean {
  if (left === right) return true;
  if (typeof left === "string" || typeof right === "string" || left === undefined || right === undefined) return false;
  return left.contractId === right.contractId;
}

function computeAmendChanges(
  entry: Extract<JournalEntry, { kind: "amend" }>,
  previousTerms: ContractTerms,
  previousTarget: ContractState["coordinates"]["target"],
): AmendHistoryChanges | undefined {
  const beforeDoc = previousTerms.document.bytes;
  const afterDoc = entry.data.document.bytes;
  const sections = changedHistorySections(beforeDoc, afterDoc);
  const stat = beforeDoc === afterDoc ? undefined : lineDiffStat(beforeDoc, afterDoc);
  const nextTarget =
    entry.data.target === undefined ? previousTarget : entry.data.target === null ? undefined : entry.data.target;
  const targetChanged = entry.data.target !== undefined && !sameHistoryTarget(previousTarget, nextTarget);
  const prevGates = new Set(previousTerms.gates);
  const nextGates = new Set(entry.data.gates);
  const gatesAdded: Gate[] = entry.data.gates.filter((item) => !prevGates.has(item));
  const gatesRemoved: Gate[] = previousTerms.gates.filter((item) => !nextGates.has(item));
  const prevAfter = new Set(previousTerms.after);
  const nextAfter = new Set(entry.data.after);
  const afterAdded: ContractId[] = entry.data.after.filter((item) => !prevAfter.has(item));
  const afterRemoved: ContractId[] = previousTerms.after.filter((item) => !nextAfter.has(item));
  const hasAny =
    sections.length > 0 ||
    targetChanged ||
    gatesAdded.length > 0 ||
    gatesRemoved.length > 0 ||
    afterAdded.length > 0 ||
    afterRemoved.length > 0;
  if (!hasAny) return undefined;
  return {
    ...(sections.length === 0 ? {} : { sections }),
    ...(stat === undefined ? {} : { insertions: stat.insertions, deletions: stat.deletions }),
    ...(targetChanged ? { targetChanged: true as const } : {}),
    ...(gatesAdded.length === 0 ? {} : { gatesAdded }),
    ...(gatesRemoved.length === 0 ? {} : { gatesRemoved }),
    ...(afterAdded.length === 0 ? {} : { afterAdded }),
    ...(afterRemoved.length === 0 ? {} : { afterRemoved }),
  };
}

/** Project selected ascending addresses with one forward replay of bind and amend context. */
function projectJournalRows(journal: ObservedJournal, positions: readonly number[]) {
  const context: HistoryEntryContext = {
    activeTerms: undefined,
    activeTarget: undefined,
    verificationByDocument: new Map(),
  };
  let nextIndex = 0;
  return positions.map((position) => {
    while (nextIndex < position - 1) {
      const entry = journal.entries[nextIndex++]!;
      if (entry.kind === "bind") {
        context.activeTerms = entry.data.terms;
        context.activeTarget = entry.data.coordinates.target;
      } else if (entry.kind === "amend") {
        context.activeTerms = entry.data;
        if (entry.data.target !== undefined) context.activeTarget = entry.data.target ?? undefined;
      }
    }
    const entry = journal.entries[position - 1]!;
    return {
      position,
      event: journalRecord(entry, position, journal.addresses, context),
      previousDocument: entry.kind === "amend" ? context.activeTerms?.document.bytes : undefined,
    };
  });
}

function amendHistoryRecord(
  common: Readonly<{ id: string; at: string }>,
  entry: Extract<JournalEntry, { kind: "amend" }>,
  context: HistoryEntryContext,
): Extract<ContractJournalRow, { kind: "amend" }> {
  const changes =
    context.activeTerms === undefined
      ? undefined
      : computeAmendChanges(entry, context.activeTerms, context.activeTarget);
  return {
    ...common,
    kind: "amend",
    ...(entry.data.target === null ? { target: null } : historyTarget(entry.data.target)),
    ...(changes === undefined ? {} : { changes }),
    document: entry.data.document.bytes,
    gates: entry.data.gates,
    requirements: entry.data.requirements,
    after: entry.data.after,
  };
}

function historyVerification(
  { bytes, key }: ContractTerms["document"],
  cache: HistoryEntryContext["verificationByDocument"],
): HistoryVerification | null {
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  let result: HistoryVerification | null = null;
  try {
    const { verification } = decodeContractDocument(bytes, { allowLegacySections: true });
    result = { positions: verificationPositions(verification), count: verification.length };
  } catch {
    // Older terms can still supply their stored requirement order.
  }
  cache.set(key, result);
  return result;
}

function attestationHistoryRecord(
  common: Readonly<{ id: string; at: string }>,
  entry: Extract<JournalEntry, { kind: "attestation" }>,
  context: HistoryEntryContext,
): Extract<ContractJournalRow, { kind: "attestation" }> {
  const { gate, requirement, subject, verdict, summary } = entry.data;
  const { activeTerms } = context;
  const verification =
    gate === VERIFIED && activeTerms !== undefined
      ? historyVerification(activeTerms.document, context.verificationByDocument)
      : null;
  const requirements = activeTerms?.requirements[gate] ?? [];
  const position = verification === null ? requirements.indexOf(requirement) + 1 : verification.positions.get(requirement);
  return {
    ...common,
    kind: "attestation",
    gate,
    requirement,
    subject,
    verdict,
    ...(summary === undefined ? {} : { summary }),
    ...(position ? { position, requirementCount: verification?.count ?? requirements.length } : {}),
  };
}

function journalRecord(
  entry: JournalEntry,
  position: number,
  addresses: ObservedJournal["addresses"],
  context: HistoryEntryContext,
): ContractJournalRow {
  const common = { id: String(position), at: entry.at };
  switch (entry.kind) {
    case "bind": {
      const { coordinates, terms: bound } = entry.data;
      return {
        ...common,
        kind: "bind",
        start: coordinates.start,
        ...historyTarget(coordinates.target),
        document: bound.document.bytes,
        gates: bound.gates,
        requirements: bound.requirements,
        after: bound.after,
      };
    }
    case "amend":
      return amendHistoryRecord(common, entry, context);
    case "deliver": {
      const { tenderSnapshot, integration, note, policy } = entry.data;
      return {
        ...common,
        kind: "deliver",
        candidate: tenderSnapshot,
        integration: integration.snapshot,
        contentId: integration.changeId,
        predecessor: integration.predecessor,
        ...(note === undefined ? {} : { note }),
        requireBranchesToBeUpToDate: policy.requireBranchesToBeUpToDate,
      };
    }
    case "reintegrated":
      return {
        ...common,
        kind: "reintegrated",
        predecessor: entry.data.predecessor,
        integration: entry.data.snapshot,
      };
    case "attestation":
      return attestationHistoryRecord(common, entry, context);
    case "claimed": {
      const delivery = addresses.get(entry.data.delivery);
      if (delivery === undefined)
        throw new KeiyakuError(
          "authority-corruption",
          `claimed delivery is not a journal entry: ${entry.data.delivery}`,
        );
      return { ...common, kind: "claimed", deliveryId: delivery };
    }
    case "arc":
      return {
        ...common,
        kind: "arc",
        chapter: entry.data.seq,
        title: entry.data.title,
        body: entry.data.body,
      };
    case "abandoned":
      return {
        ...common,
        kind: "abandoned",
        ...(entry.data.note === undefined ? {} : { note: entry.data.note }),
      };
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Anchor each available Dispatch to the journal row it follows in the existing
 * chronological merge. Journal wins equal-time ties and sequence breaks its own;
 * a Dispatch earlier than the first journal row belongs to that first row.
 */
function associateDispatches(
  entries: readonly JournalEntry[],
  dispatches: readonly Dispatch[],
  contractId: ContractId,
): ReadonlyMap<number, readonly ContractDispatchRow[]> {
  const chronological = entries
    .map((entry, index) => ({ position: index + 1, at: entry.at }))
    .sort((left, right) => (left.at === right.at ? left.position - right.position : compareText(left.at, right.at)));
  const own = dispatches
    .filter((dispatch) => dispatch.contractId === contractId)
    .sort((left, right) =>
      left.dispatchedAt === right.dispatchedAt
        ? compareText(left.akumaId, right.akumaId)
        : compareText(left.dispatchedAt, right.dispatchedAt),
    );
  const grouped = new Map<number, ContractDispatchRow[]>();
  let nextJournal = 0;
  // Earlier than every journal timestamp belongs to the first appended row.
  let position = 1;
  for (const dispatch of own) {
    while (chronological[nextJournal] !== undefined && chronological[nextJournal]!.at <= dispatch.dispatchedAt) {
      position = chronological[nextJournal++]!.position;
    }
    const rows = grouped.get(position) ?? [];
    rows.push({ kind: "dispatch", at: dispatch.dispatchedAt, akumaId: dispatch.akumaId });
    grouped.set(position, rows);
  }
  return grouped;
}

/** One bounded journal page over the complete observation, with available enrichment. */
async function journalPage(
  observation: GitReadObservation,
  scope: RepositoryScope,
  contractId: ContractId,
  journal: ObservedJournal,
  request: HistoryCursor,
): Promise<ContractHistory> {
  const page = selectHistoryPage(
    journal.entries.map((_entry, index) => index + 1),
    (position) => position,
    request,
  );
  let associations: ReadonlyMap<number, readonly ContractDispatchRow[]> = new Map();
  let coverage: Extract<ContractHistory, { kind: "contract" }>["dispatches"];
  try {
    const { facts, partial } = await observeDispatchesAt(observation);
    associations = associateDispatches(journal.entries, facts, contractId);
    coverage = partial;
  } catch (error) {
    const category = errorCategory(error);
    if (category === "aborted" || scope.signal?.aborted === true) throw error;
    coverage = {
      kind: "unavailable",
      category: category === "authority-corruption" ? category : "internal",
      diagnostic: error instanceof Error ? error.message : String(error),
    };
  }
  const events: ContractHistoryEvent[] = [];
  for (const { event, position } of projectJournalRows(journal, page.rows)) {
    events.push(event, ...(associations.get(position) ?? []));
  }
  return {
    kind: "contract",
    contractId,
    events,
    ...(page.omitted === 0 ? {} : { omitted: page.omitted }),
    lowestRetainedSequence: 1,
    highestSequence: journal.entries.length,
    ...(coverage === undefined ? {} : { dispatches: coverage }),
  };
}

/** Internal constructor capability; callers select a Contract through Keis.of. */
export function createKeiHandle(
  id: ContractId,
  scope: RepositoryScope,
  composition: LocalContractCompositionCapture,
): Kei {
  return Reflect.construct(Kei, [KEIYAKU_HANDLE, id, scope, composition]) as Kei;
}

/** Internal package composition capability; not exported from the package root. */
export function seatForKei(value: unknown): HandleSeat | null {
  return value !== null && (typeof value === "object" || typeof value === "function")
    ? (KEIYAKU_SEATS.get(value) ?? null)
    : null;
}

function changedAmendTerms(before: ContractState["terms"], after: ContractState["terms"]): readonly string[] {
  return [
    ...(before.gates.length === after.gates.length && before.gates.every((gate, index) => gate === after.gates[index])
      ? []
      : ["gates"]),
    ...(before.after.length === after.after.length && before.after.every((id, index) => id === after.after[index])
      ? []
      : ["after"]),
  ];
}

function persistedDocument(bytes: string): ReturnType<typeof decodeContractDocument> {
  try {
    return decodeContractDocument(bytes, { allowLegacySections: true });
  } catch (cause) {
    throw new KeiyakuError("authority-corruption", "undecodable persisted Contract document", { cause });
  }
}

function derivedDocument(state: ContractState): DocumentDerivation {
  return documentDerivation(persistedDocument(state.terms.document.bytes));
}

function observationOptions(options: MutationObservation | undefined): ExecutionObserver | undefined {
  if (options === undefined) return undefined;
  const input = requireInput(options, "observation options", ["observe"]);
  if (input.observe !== undefined && typeof input.observe !== "function")
    throw new KeiyakuError("invalid-input", "observe must be a function");
  return input.observe as ExecutionObserver | undefined;
}

type DeliverValues = Readonly<{
  message?: string;
  includeDirty: boolean;
  materializeConflict: boolean;
  overwrite: boolean;
  signal?: AbortSignal;
}>;

function normalizeDeliverInput(input: DeliverInput | undefined): DeliverValues {
  const values =
    input === undefined
      ? undefined
      : requireInput(input, "deliver input", ["message", "includeDirty", "materializeConflict", "overwrite", "signal"]);
  const message = optionalNonblank(values?.message, "deliver message");
  const signal = optionalSignal(values?.signal);
  return {
    ...(message === undefined ? {} : { message }),
    includeDirty: optionalBoolean(values?.includeDirty, "includeDirty") ?? false,
    materializeConflict: optionalBoolean(values?.materializeConflict, "materializeConflict") ?? false,
    overwrite: optionalBoolean(values?.overwrite, "overwrite") ?? false,
    ...(signal === undefined ? {} : { signal }),
  };
}

async function advanceAndContinue(
  accumulator: InvocationAccumulator,
  scope: RepositoryScope,
  channel: GitDecodeChannel,
  checkpoint: ContractCheckpoint,
) {
  const { signal } = scope;
  const contractId = checkpoint.state.id;
  const { checkpoint: completed, placement } = await completeCandidate({
    repository: scope,
    channel,
    checkpoint,
    progress: accumulator,
    ...(signal === undefined ? {} : { signal }),
  });
  const integration = completed.state.currentIntegration?.snapshot;
  if (!placement.placed) return { integration, tail: { placement } };
  let resolvedPlacement = placement;
  try {
    const before = placement.before ?? completed.state.currentIntegration?.predecessor;
    const diff = before === undefined ? null : await readPlacementDiffStat(scope, before, placement.after);
    if (diff === null)
      accumulator.recordPresentationDiagnostic(contractId, "placement diffstat unavailable: snapshots missing");
    else resolvedPlacement = accumulator.enrichCompletion(contractId, diff);
  } catch (error) {
    accumulator.recordPresentationDiagnostic(
      contractId,
      `placement diffstat unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  accumulator.observe({ kind: "stage", contractId, stage: "continuation", state: "started" });
  const continuation = await continueDeliveredDependents({
    scope,
    channel,
    progress: accumulator,
    primary: contractId,
    ...(signal === undefined ? {} : { signal }),
  });
  accumulator.observe({ kind: "stage", contractId, stage: "continuation", state: "finished" });
  return {
    integration,
    tail: {
      placement: resolvedPlacement,
      ...(Object.keys(continuation).length === 0 ? {} : { continuation }),
    },
  };
}
