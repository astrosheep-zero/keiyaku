import { randomBytes } from "node:crypto";
import { lifecycleSelection } from "../bounded-list.js";
import { decodeContractDocument } from "../document/decode.js";
import type { DecodedContractDocument } from "../document/types.js";
import { contractIdFromSegment, targetName, type ContractId, type ContractState } from "../core/facts/types.js";
import type { DebtId } from "../debt/identity.js";
import { KeiyakuError, isKeiyakuError } from "../errors.js";
import { gitObjectIdForSnapshot } from "../git/identity.js";
import { withGitDecodeChannel } from "../git/read-observation.js";
import { mintIdentitySegment } from "../identity/mint.js";
import { fitIdentityStemWords, normalizeIdentityStem } from "../identity/normalize.js";
import { bindOperation, type BindTargetSelection } from "../protocol/bind.js";
import { contractCatalogueOperation, stateOperation, type RepositoryScope } from "../protocol/operations.js";
import { compactRetry } from "../protocol/result-reasons.js";
import { admitWithDebtHolderFence, claimDebtHolder } from "../settlement/holder.js";
import { resolveContract } from "./address.js";
import type { BindOutcome } from "./contract-outcomes.js";
import {
  captureLocalContractComposition,
  derivedGates,
  derivedHooks,
  gateNames,
  type LocalContractCompositionCapture,
} from "./contract-settings.js";
import type {
  BindInput,
  ContractList,
  ContractListInput,
  ContractResolveInput,
  ContractResolution,
  KeisOptions,
} from "./contract-types.js";
import {
  validateContractWait,
  waitContractLocal,
  type ContractWaitInput,
  type ContractWaitResult,
} from "./contract-wait.js";
import {
  callerContractId,
  contractTerms,
  documentDerivation,
  normalizedList,
  requireInput,
  requireMarkdown,
  debtOption,
} from "./input.js";
import { invokeContract, type ContractInvocation } from "./invocation.js";
import { createKeiHandle, type Kei } from "./kei.js";
import { readContractValue, refused, validated } from "./outcome.js";
import {
  reconcileAffectedContracts,
  reconcileLocal,
  type ReconcileCompletion,
  type RepoReconcileReport,
} from "./reconcile.js";
import { observeRegion, warnBroadRegion } from "./region.js";
import { scopeForRepo, type Repo } from "./repo.js";

export type ReconcileInput = Readonly<{ contract?: string; retryHooks?: boolean }>;
export interface KeisReconcile {
  (input: ReconcileInput & Readonly<{ contract: string }>): Promise<ReconcileCompletion>;
  (input: ReconcileInput & Readonly<{ contract?: undefined }>): Promise<RepoReconcileReport>;
  (input: ReconcileInput): Promise<ReconcileCompletion | RepoReconcileReport>;
}

export type Keis = Readonly<{
  bind(input: BindInput): Promise<BindOutcome>;
  kei(id: ContractId): Kei;
  resolve(input: ContractResolveInput): Promise<ContractResolution>;
  list(input?: ContractListInput): Promise<ContractList>;
  wait(input: ContractWaitInput): Promise<ContractWaitResult>;
  reconcile: KeisReconcile;
}>;

/** Captures one Repo and immutable Contract settings. */
export const Keis = Object.freeze({
  of(repo: Repo, input?: KeisOptions): Keis {
    const composition = captureLocalContractComposition(input);
    const scope = scopeForRepo(repo);
    // Explicit repair shares the captured hooks without giving Kei a separate repair entry.
    function run(input: ReconcileInput & Readonly<{ contract: string }>): Promise<ReconcileCompletion>;
    function run(input: ReconcileInput & Readonly<{ contract?: undefined }>): Promise<RepoReconcileReport>;
    function run(input: ReconcileInput): Promise<ReconcileCompletion | RepoReconcileReport>;
    async function run(input: ReconcileInput): Promise<ReconcileCompletion | RepoReconcileReport> {
      const values = requireInput(input, "Keis.reconcile input", ["contract", "retryHooks"]);
      const contract = values.contract;
      if (contract !== undefined && typeof contract !== "string")
        throw new KeiyakuError("invalid-input", "contract must be a string");
      if (values.retryHooks !== undefined && typeof values.retryHooks !== "boolean")
        throw new KeiyakuError("invalid-input", "retryHooks must be a boolean");
      const hooks = derivedHooks(composition);
      return await reconcileLocal(
        scope,
        hooks,
        values.retryHooks ?? false,
        contract === undefined ? undefined : callerContractId(contract),
      );
    }

    return Object.freeze({
      bind: (operation: BindInput) => bindKei(scope, operation, composition),
      kei: (id: ContractId) => {
        if (typeof id !== "string") throw new KeiyakuError("invalid-input", "contract ID must be a string");
        return createKeiHandle(callerContractId(id), scope, composition);
      },
      resolve: (operation: ContractResolveInput) => resolveContract(scope, operation),
      list: async (operation: ContractListInput = {}) => {
        const values = requireInput(operation, "Keis.list input", ["selection", "limit"]);
        const selection = lifecycleSelection(values.selection);
        const limit = values.limit;
        if (limit !== undefined && typeof limit !== "number")
          throw new KeiyakuError("invalid-input", "Contract list limit must be a number");
        return listKeis(scope, { selection, ...(limit === undefined ? {} : { limit }) });
      },
      wait: async (operation: ContractWaitInput) => await waitContractLocal(validateContractWait(scope, operation)),
      reconcile: run,
    });
  },
});

export async function listKeis(
  scope: RepositoryScope,
  input: ContractListInput,
  ids?: ReadonlySet<ContractId>,
): Promise<ContractList> {
  const { selection = "active", limit } = input;
  return readContractValue(() =>
    withGitDecodeChannel(scope, (channel) =>
      contractCatalogueOperation({
        scope,
        channel,
        selection,
        ...(ids === undefined ? {} : { ids }),
        ...(limit === undefined ? {} : { limit }),
      }),
    ),
  );
}

type BindSource = Readonly<{ document: DecodedContractDocument }> | Readonly<{ forkOf: ContractId }>;
type PreparedBind = BindSource &
  Readonly<{
    target?: string | null;
    after?: readonly ContractId[];
    gates?: readonly string[];
    debt?: DebtId;
  }>;

/** Decode caller Markdown once, before any Repo observation. */
export function prepareContractTerms(markdown: string): DecodedContractDocument {
  return decodeContractDocument(markdown, { requireTimeout: true });
}

async function bindKei(
  scope: RepositoryScope,
  input: BindInput,
  composition: LocalContractCompositionCapture,
): Promise<BindOutcome> {
  const prepared = validated((): PreparedBind => {
    const values = requireInput(input, "Keis.bind input");
    const { forkOf, target, debt, after, gates } = requireInput(values, "Keis.bind input", [
      values.forkOf === undefined ? "terms" : "forkOf",
      "debt",
      "target",
      "after",
      "gates",
    ]);
    if (target !== undefined && target !== null && typeof target !== "string")
      throw new KeiyakuError("invalid-input", "target must be a string or null");
    if (forkOf !== undefined && typeof forkOf !== "string")
      throw new KeiyakuError("invalid-input", "forkOf must be a ContractId");
    const source: BindSource =
      forkOf === undefined
        ? { document: prepareContractTerms(requireMarkdown(values.terms, "terms")) }
        : { forkOf: callerContractId(forkOf) };
    const selectedDebt = debtOption(debt);
    const selectedGates = gateNames(gates);
    return {
      ...source,
      ...(target === undefined ? {} : { target }),
      ...(selectedDebt === undefined ? {} : { debt: selectedDebt }),
      ...(selectedGates === undefined ? {} : { gates: selectedGates }),
      ...(after === undefined ? {} : { after: normalizedList(after, "after", callerContractId) }),
    };
  });
  return bindPrepared(scope, prepared, composition);
}

function forkDocument(sourceId: ContractId, bytes: string): ReturnType<typeof decodeContractDocument> {
  let sourceDocument: ReturnType<typeof decodeContractDocument>;
  try {
    sourceDocument = decodeContractDocument(bytes);
  } catch (error) {
    if (isKeiyakuError(error, "authority-corruption")) throw error;
    throw new KeiyakuError("authority-corruption", `fork source ${sourceId} has an undecodable document`, {
      cause: error,
    });
  }
  const markdown = sourceDocument.document.bytes.replace(
    /^\s*#\s*[^\r\n]*(?:\r?\n|$)/u,
    `# Fork \u00b7 ${sourceDocument.title}${sourceDocument.document.bytes.includes("\r\n") ? "\r\n" : "\n"}`,
  );
  return prepareContractTerms(markdown);
}

async function prepareFork({ scope, channel }: ContractInvocation, forkOf: ContractId) {
  const source = await stateOperation({ scope, channel, contractId: forkOf });
  if (source === null) return { kind: "refused", refusal: { kind: "fork-source-missing" } } as const;
  const sourceOid = gitObjectIdForSnapshot(source.coordinates.start);
  const sourceObject = (await channel.readObjects([sourceOid])).get(sourceOid);
  if (sourceObject === undefined) throw new Error(`missing fork source object observation: ${forkOf}`);
  if (sourceObject.kind !== "present" || sourceObject.type !== "commit") {
    return { kind: "refused", refusal: { kind: "fork-source-unavailable" } } as const;
  }
  const currentSource = await stateOperation({ scope, channel, contractId: forkOf });
  if (
    currentSource === null ||
    currentSource.head !== source.head ||
    currentSource.coordinates.start !== source.coordinates.start ||
    currentSource.terms.document.key !== source.terms.document.key
  ) {
    return { kind: "refused", refusal: { kind: "fork-source-moved" } } as const;
  }
  return { source: currentSource, document: forkDocument(forkOf, currentSource.terms.document.bytes) };
}

function bindTarget(target: string | null | undefined, source?: ContractState): BindTargetSelection {
  if (target === null) return { kind: "targetless" };
  if (target !== undefined) return { kind: "explicit", target };
  if (source === undefined) return { kind: "current-branch" };
  const inherited = source.coordinates.target;
  if (inherited === undefined) return { kind: "targetless" };
  return typeof inherited === "string"
    ? { kind: "explicit", target: inherited }
    : { kind: "contract", contractId: inherited.contractId, inherited };
}

type BindTerms = Omit<Parameters<typeof bindOperation>[0], keyof ContractInvocation | "contractId" | "decorateOffer">;

function admitBind(context: ContractInvocation, title: string, debt: DebtId | undefined, prepared: BindTerms) {
  const admit = () =>
    mintIdentitySegment({
      stem: fitIdentityStemWords({ stem: normalizeIdentityStem({ source: title }) || "contract", maxCodePoints: 32 }),
      attempts: 4,
      drawSuffix: () => randomBytes(2).toString("hex"),
      attempt: (segment) =>
        bindOperation({
          ...context,
          ...prepared,
          contractId: contractIdFromSegment(segment),
          ...(debt === undefined ? {} : { decorateOffer: ({ contractId }) => [claimDebtHolder(debt, contractId)] }),
        }),
      collision: (result) => result.kind === "refused" && result.refusal.kind === "contract-exists",
    });
  if (debt === undefined) return admit();
  return admitWithDebtHolderFence(context.scope, debt, admit, (diagnostic) => {
    const fact = context.progress.binding();
    if (fact === undefined) throw new Error("confirmed bind has no admitted fact");
    context.progress.recordWarning(fact.contract, diagnostic);
  });
}

export async function bindPrepared(
  scope: RepositoryScope,
  input: PreparedBind,
  composition: LocalContractCompositionCapture,
): Promise<BindOutcome> {
  const gates = "document" in input || input.gates !== undefined ? derivedGates(composition, input.gates) : undefined;
  const hooks = derivedHooks(composition);
  return await invokeContract<BindOutcome>("bind", { scope, composition }, async (context) => {
    const { progress } = context;
    const prepared =
      "forkOf" in input ? await prepareFork(context, input.forkOf) : { document: input.document, source: undefined };
    if ("refusal" in prepared) return refused(prepared.refusal);
    const { document, source } = prepared;
    const terms = contractTerms(document, gates ?? source?.terms.gates ?? [], input.after ?? source?.terms.after ?? []);
    const admission = await admitBind(context, document.title, input.debt, {
      terms,
      targetSelection: bindTarget(input.target, source),
      verification: documentDerivation(document).verification,
      ...(source === undefined
        ? {}
        : {
            coordinates: { start: source.coordinates.start },
            source: {
              contractId: source.id,
              head: source.head,
              start: source.coordinates.start,
              document: source.terms.document.key,
            },
          }),
    });
    if (admission.kind === "refused") return refused(admission.refusal);
    if (admission.kind !== "accepted") return compactRetry(admission);
    const { region } = document;
    const bind = progress.binding();
    if (bind?.contract !== admission.state.id) throw new Error("bind receipt requires its admitted coordinates");
    const {
      contract: contractId,
      data: {
        coordinates: { target },
      },
    } = bind;
    if (admission.targetWarning !== undefined) progress.recordWarning(contractId, admission.targetWarning);
    const addressed = { ...context, contractId };
    warnBroadRegion(addressed, region);
    const worktreePath = await reconcileAffectedContracts(addressed, hooks);
    const createHooks = progress
      .snapshot()
      .effects.flatMap((record) =>
        record.contract === contractId && record.kind === "movement" && record.effect.kind === "worktree-hooks"
          ? record.effect.hooks
          : [],
      );
    const overlaps = await observeRegion(addressed, region);
    // The returned native handle outlives this invocation and cannot inherit its caller.
    const { onAdmittedFacts: _onAdmittedFacts, ...handleComposition } = composition;
    return Object.defineProperty(
      {
        kind: "accepted" as const,
        contractId,
        ...(target === undefined ? {} : { target: targetName(target) }),
        ...(worktreePath === undefined ? {} : { worktreePath }),
        ...(createHooks.length === 0 ? {} : { createHooks }),
        ...overlaps,
        kei: createKeiHandle(contractId, scope, handleComposition),
      },
      "kei",
      { enumerable: false, writable: false, configurable: false },
    );
  });
}
