/** @architectureCompositionRoot */
import { decodeContractDocument } from "../document/decode.js";
import type { DecodedContractDocument } from "../document/types.js";
import { targetName, type ContractId } from "../core/facts/types.js";
import { KeiyakuError } from "../errors.js";
import type { WorktreeHooks } from "../git/hooks.js";
import type { GitDecodeChannel } from "../git/read-observation.js";
import type { RepositoryScope } from "../protocol/operations.js";
import type { BindTargetSelection } from "../protocol/bind.js";
import { admitForkBind, bindMarkdown } from "./bind.js";
import type { BindOutcome } from "./contract-outcomes.js";
import {
  captureLocalContractComposition,
  derivedGates,
  derivedHooks,
  gateNames,
  type LocalContractCompositionCapture,
} from "./contract-settings.js";
import type { BindInput } from "./contract-types.js";
import { callerContractId, normalizedList, requireInput, requireMarkdown, debtOption } from "./input.js";
import { InvocationAccumulator } from "./invocation.js";
import { invokeContract, type Kei, type createKeiHandle } from "./kei.js";
import { validated } from "./outcome.js";
import { reconcileAffectedContracts } from "./reconcile.js";
import { compactReason, compactRetry } from "../protocol/result-reasons.js";
import { broadRegionWarning, observeRegion } from "./region.js";

/** The one place a caller's omitted target becomes product behavior. */
function bindTargetSelection(target: string | null | undefined): BindTargetSelection {
  if (target === undefined) return { kind: "current-branch" };
  return target === null ? { kind: "targetless" } : { kind: "explicit", target };
}

function bindInput(input: BindInput, composition: LocalContractCompositionCapture, prepared?: DecodedContractDocument) {
  const values = validated(() => requireInput(input, "Keis.bind input"));
  const allowed =
    values.forkOf === undefined
      ? ["terms", "debt", "target", "after", "gates"]
      : ["forkOf", "debt", "target", "after", "gates"];
  requireInput(values, "Keis.bind input", allowed);
  return validated(() => {
    const forkOf = values.forkOf;
    if (values.target !== undefined && values.target !== null && typeof values.target !== "string")
      throw new KeiyakuError("invalid-input", "target must be a string or null");
    const document =
      forkOf === undefined ? (prepared ?? prepareContractTerms(requireMarkdown(values.terms, "terms"))) : undefined;
    if (forkOf !== undefined && typeof forkOf !== "string")
      throw new KeiyakuError("invalid-input", "forkOf must be a ContractId");
    const derived =
      forkOf === undefined || values.gates !== undefined
        ? derivedGates(composition, gateNames(values.gates))
        : undefined;
    return {
      forkOf: forkOf === undefined ? undefined : callerContractId(forkOf),
      document,
      target: values.target,
      debt: debtOption(values.debt),
      gates: derived,
      after:
        forkOf === undefined || values.after !== undefined
          ? normalizedList(values.after, "after", callerContractId)
          : undefined,
    };
  });
}

/**
 * One Contract bind. An omitted Markdown target names the current branch of the caller's explicit
 * Repo worktree coordinate, `null` is deliberately targetless, and a string is that literal target.
 */
export async function bindKei(
  scope: RepositoryScope,
  input: BindInput,
  createHandle: typeof createKeiHandle,
  composition: LocalContractCompositionCapture = captureLocalContractComposition(),
  preparedDocument?: DecodedContractDocument,
): Promise<BindOutcome> {
  const prepared = bindInput(input, composition, preparedDocument);
  const hooks = derivedHooks(composition);
  const { forkOf, document, target } = prepared;
  // The returned native handle outlives this invocation and cannot inherit its caller.
  const { onAdmittedFacts: _onAdmittedFacts, ...handleComposition } = composition;
  const handle = (id: ContractId) => createHandle(id, scope, handleComposition);
  const accumulator = new InvocationAccumulator();
  return await invokeContract<BindOutcome>("bind", scope, accumulator, { composition }, async (channel) => {
    const context = { scope, channel, hooks, accumulator, handle };
    if (forkOf === undefined) {
      if (document === undefined) throw new Error("Markdown bind requires its prepared document");
      return await markdownBind(prepared, document, context);
    }
    const fork = await admitForkBind({
      scope,
      channel,
      progress: accumulator,
      sourceId: forkOf,
      ...(target === undefined ? {} : { target }),
      ...(prepared.gates === undefined ? {} : { gates: prepared.gates }),
      ...(prepared.after === undefined ? {} : { after: prepared.after }),
      ...(prepared.debt === undefined ? {} : { debt: prepared.debt }),
      onReleaseFailure: (diagnostic) => {
        const fact = accumulator.firstFact("bind");
        if (fact === undefined) throw new Error("confirmed bind has no admitted fact");
        accumulator.recordWarning(fact.contract, diagnostic);
      },
    });
    if (fork.kind === "refused") return { kind: "refused", reason: fork.refusal };
    return await bindAnswer(context, fork.admission, fork.document.region);
  });
}

type BindContext = Readonly<{
  scope: RepositoryScope;
  channel: GitDecodeChannel;
  hooks: WorktreeHooks;
  accumulator: InvocationAccumulator;
  handle: (id: ContractId) => Kei;
}>;

async function bindAnswer(
  { accumulator, scope, channel, hooks, handle }: BindContext,
  leading: Awaited<ReturnType<typeof bindMarkdown>>,
  region: Parameters<typeof observeRegion>[3],
): Promise<BindOutcome> {
  if (leading.kind === "refused") {
    const { refusal } = leading;
    return {
      kind: "refused",
      reason: refusal.kind === "target-workspace-unavailable" ? compactReason(refusal) : refusal,
    };
  }
  if (leading.kind !== "accepted") return compactRetry(leading);
  const bind = accumulator.firstFact("bind");
  if (bind?.contract !== leading.state.id) throw new Error("bind receipt requires its admitted coordinates");
  const {
    contract: id,
    data: {
      coordinates: { target },
    },
  } = bind;
  if (leading.targetWarning !== undefined) accumulator.recordWarning(id, leading.targetWarning);
  const regionWarning = broadRegionWarning(region);
  if (regionWarning !== undefined) accumulator.recordWarning(id, regionWarning);
  const worktreePath = await reconcileAffectedContracts(accumulator, id, scope, channel, hooks);
  const createHooks = accumulator
    .snapshot()
    .effects.flatMap((record) =>
      record.contract === id && record.kind === "movement" && record.effect.kind === "worktree-hooks"
        ? record.effect.hooks
        : [],
    );
  const { overlapError, ...overlaps } = await observeRegion(scope, channel, id, region);
  if (overlapError !== undefined) accumulator.recordWarning(id, `Region overlap unavailable: ${overlapError}`);
  return Object.defineProperty(
    {
      kind: "accepted" as const,
      contractId: id,
      ...(target === undefined ? {} : { target: targetName(target) }),
      ...(worktreePath === undefined ? {} : { worktreePath }),
      ...(createHooks.length === 0 ? {} : { createHooks }),
      ...overlaps,
      kei: handle(id),
    },
    "kei",
    { enumerable: false, writable: false, configurable: false },
  );
}

async function markdownBind(
  prepared: ReturnType<typeof bindInput>,
  document: DecodedContractDocument,
  context: BindContext,
): Promise<BindOutcome> {
  const { debt, target, gates, after } = prepared;
  if (gates === undefined || after === undefined) throw new Error("Markdown bind requires prepared terms");
  const targetSelection = bindTargetSelection(target);
  const admission = await bindMarkdown({
    scope: context.scope,
    channel: context.channel,
    document,
    gates,
    progress: context.accumulator,
    after,
    targetSelection,
    ...(debt === undefined ? {} : { debt }),
    onReleaseFailure: (diagnostic) => {
      const fact = context.accumulator.firstFact("bind");
      if (fact === undefined) throw new Error("confirmed bind has no admitted fact");
      context.accumulator.recordWarning(fact.contract, diagnostic);
    },
  });
  return await bindAnswer(context, admission, document.region);
}

/** Decode caller Markdown once at the library edge, before any Repo observation. */
export function prepareContractTerms(markdown: string): DecodedContractDocument {
  return decodeContractDocument(markdown, { requireTimeout: true });
}
