import { authorityCorruptionError } from "../core/facts/errors.js";
import {
  attachErrorEvidence,
  isKeiyakuError,
  KeiyakuError,
  errorCategory,
  type KeiyakuErrorCategory,
  type KeiyakuErrorOptions,
} from "../errors.js";
import type { ContractId, JournalEntry, SnapshotId } from "../core/facts/types.js";
import { decodeJournal, encodeEntry } from "../core/facts/codec.js";
import type { Effect as ReconciliationEffect, ReconcileLag } from "../git/reconcile.js";
import type { ContractFileLag } from "../contract-worktree.js";
import { placementOutcome, type PlacementReceipt } from "../protocol/completion.js";
import { compactDelivery } from "../protocol/result-leaves.js";
import { verificationAdmissionOutcome, type VerificationCheck } from "../protocol/verify.js";
import {
  compactReason,
  compactRetry,
  type IntegrationProblem,
  type TargetWorkspaceReason,
} from "../protocol/result-reasons.js";
import type { ProtocolTerminal } from "../protocol/run.js";
import { publicationKey } from "../protocol/progress.js";

import { compactContinuationStop, type ContinuationReport } from "./continuation.js";
import type { SpawnResult } from "./akuma-creation.js";
export { KeiyakuError, errorCategory } from "../errors.js";
import type { AkumaTellResult } from "../akuma/selection-observation.js";
import type { InvocationSnapshot } from "./invocation.js";

export type ContractVerb = "bind" | "amend" | "deliver" | "verify" | "review" | "deliver-preview" | "abandon";

// Raw physical reports stay in the invocation's private custody. Only actionable leaves cross
// the result boundary; the same owner classification is used by reconcile and mutation results.
export type { ReconciliationEffect };
export type ReconciliationLag = ReconcileLag | ContractFileLag;
export function classifyReconcileLag(
  lag: ReconciliationLag,
): Readonly<{ scope: "none" | "placement" | "reconciliation"; failure: boolean }> {
  switch (lag.kind) {
    case "worktree-retained":
    case "unsealed-bytes":
      return { scope: "none", failure: false };
    case "target-checkout-retained":
      return { scope: "placement", failure: false };
    case "target-workspace-retained":
      return { scope: "placement", failure: true };
    case "worktree-hook-failed":
    case "reconcile-failed":
    case "contract-file-failed":
      return { scope: "reconciliation", failure: true };
    default: {
      const exhaustive: never = lag;
      return exhaustive;
    }
  }
}
type RawRefusal = Readonly<{ kind: string }>;
type Compactable = Parameters<typeof compactReason>[0];
type Compacted<Reason> = Reason extends Compactable
  ? Reason extends { kind: "target-workspace-unavailable" }
    ? TargetWorkspaceReason
    : Exclude<IntegrationProblem, { kind: "integration-unsupported" }>
  : Reason;

export function refused<Reason extends RawRefusal>(
  refusal: Reason,
): Readonly<{ kind: "refused"; reason: Compacted<Reason> }>;
export function refused(refusal: RawRefusal) {
  const reason =
    refusal.kind === "target-workspace-unavailable" || refusal.kind === "integration-failed"
      ? compactReason(refusal as Compactable)
      : refusal;
  return { kind: "refused" as const, reason };
}

export function mutationStop<Reason extends RawRefusal>(
  contractId: ContractId,
  admission:
    | Readonly<{ kind: "refused"; refusal: Reason }>
    | ProtocolTerminal
    | Readonly<{ kind: "retry"; reason: ProtocolTerminal }>,
) {
  if (admission.kind === "refused") return { contractId, ...refused(admission.refusal) };
  return { contractId, ...compactRetry(admission.kind === "retry" ? admission.reason : admission) };
}

export type Diagnostics = Readonly<{
  warnings?: readonly string[];
  errors?: readonly [string, ...string[]];
  retryable?: true;
}>;
export type RecoverySnapshot = Readonly<{ contractId?: ContractId; snapshot: SnapshotId }>;
type ContractConclusion = Diagnostics &
  Readonly<{
    kind: string;
    placement?: PlacementReceipt;
    verdict?: "satisfied" | "unsatisfied" | "incomplete";
    checks?: readonly VerificationCheck[];
    continuation?: ContinuationReport;
  }>;

/** The same dependent failure evidence feeds aggregate SDK diagnostics and receipt text. */
export function continuationErrors(continuation: ContinuationReport | undefined) {
  return (continuation?.stopped ?? []).flatMap(({ contractId, reason, diagnostic }) => {
    if (reason !== "failed" && reason !== "execution-stopped" && reason !== "retry") return [];
    const outcome = placementOutcome(reason);
    return [{ outcome, diagnostic: [contractId, reason, diagnostic].filter(Boolean).join(": ") }];
  });
}

function trailingDiagnostics(result: ContractConclusion): Diagnostics {
  const errors: string[] = [];
  let retryable = true;
  const add = (kind: "benign" | "retry" | "failed", diagnostic: string) => {
    if (kind === "benign") return;
    errors.push(diagnostic);
    retryable &&= kind === "retry";
  };
  const placement = result.placement;
  if (placement?.placed === false)
    add(placementOutcome(placement.reason), [placement.reason, placement.diagnostic].filter(Boolean).join(": "));
  for (const check of result.checks ?? []) {
    if (check.status === "stopped")
      add(
        "failed",
        `check #${check.index}: ${check.stop.kind}${"diagnostic" in check.stop && check.stop.diagnostic !== undefined ? `: ${check.stop.diagnostic}` : ""}`,
      );
    else if (typeof check.admission !== "string")
      add(
        verificationAdmissionOutcome(check.admission),
        `check #${check.index} admission: ${check.admission.kind}${"diagnostic" in check.admission ? `: ${check.admission.diagnostic}` : ""}`,
      );
  }
  for (const { outcome, diagnostic } of continuationErrors(result.continuation)) add(outcome, diagnostic);
  return requiredDiagnostics(errors, retryable);
}

/** Invocation classification consumes owner conclusions, never a fresh authority read. */
export function contractOutcomeDisposition(
  result: ContractConclusion,
): "accepted" | "incomplete" | "unsatisfied" | "refused" | "retryable" | "failed" {
  if (result.kind === "refused") return "refused";
  if (result.kind === "retry") return "retryable";
  if (result.errors !== undefined) return result.retryable === true ? "retryable" : "failed";
  const trailing = trailingDiagnostics(result);
  if (trailing.errors !== undefined) return trailing.retryable === true ? "retryable" : "failed";
  if (result.kind === "handoff" || result.verdict === "incomplete") return "incomplete";
  return result.checks !== undefined && result.verdict === "unsatisfied" ? "unsatisfied" : "accepted";
}

/** Internal accumulator carrier, not a published operation answer. */
export type InvocationEffect =
  | Readonly<{ kind: "warning" | "error"; contract: ContractId; diagnostic: string; retryable?: true }>
  | Readonly<{ kind: "movement"; contract: ContractId; effect: MovementEffect }>
  | Readonly<{ kind: "recovery"; contract: ContractId; snapshot: SnapshotId }>;

export type AdmissionEvidence =
  | Readonly<{ kind: "bind" | "amend" | "claimed" | "abandoned"; contractId?: ContractId }>
  | Readonly<{
      kind: "deliver";
      contractId?: ContractId;
      candidate: SnapshotId;
      integration: SnapshotId;
      admission?: "reused";
      contentId: string;
    }>
  | Readonly<{
      kind: "reintegrated";
      contractId?: ContractId;
      integration: SnapshotId;
      predecessor: SnapshotId;
    }>
  | Readonly<{
      kind: "attestation";
      contractId?: ContractId;
      requirement?: string;
      verdict?: "satisfied" | "unsatisfied";
    }>;
export type MovementEffect =
  | Readonly<{ kind: "worktree-created" | "worktree-removed"; path: string }>
  | Extract<ReconciliationEffect, { kind: "worktree-hooks" }>
  | Readonly<{ kind: "worktree-followed"; path: string; before: SnapshotId; after: SnapshotId }>
  | Readonly<{ kind: "target-checkout"; path: string; target: string }>
  | Readonly<{ kind: "ref"; name: string; before: string | null; after: string | null }>
  | Readonly<{ kind: "debt-settled"; debtId: string }>;
export function compactEffect(
  effect: Exclude<ReconciliationEffect, { kind: "recovery-snapshot" }>,
): MovementEffect | undefined {
  switch (effect.kind) {
    case "worktree":
      if (effect.action === "unchanged") return undefined;
      return { kind: effect.action === "created" ? "worktree-created" : "worktree-removed", path: effect.path };
    case "worktree-hooks":
      return effect.hooks.length === 0 ? undefined : effect;
    case "ref":
      return effect.before === effect.after
        ? undefined
        : { kind: "ref", name: effect.name, before: effect.before, after: effect.after };
    case "target-checkout":
      return { kind: effect.kind, path: effect.path, target: effect.target };
  }
}
type ScopedEffect = (MovementEffect | Extract<PlacementReceipt, { placed: true }>) &
  Readonly<{ contractId?: ContractId }>;

type PartialContractEnvelope = Readonly<{
  kind: "contract";
  contractId?: ContractId;
  admitted?: readonly AdmissionEvidence[];
  placement?: PlacementReceipt;
  continuation?: Pick<ContinuationReport, "stopped">;
  effects?: readonly ScopedEffect[];
  recoverySnapshots?: readonly RecoverySnapshot[];
  snapshot?: SnapshotId;
  checks?: readonly VerificationCheck[];
}> &
  Diagnostics;
type WorldFailureReceipt = Readonly<{
  kind: "world";
  contracts?: readonly import("./reconcile.js").RepoContractReconcileReport[];
}>;
export type PartialOutcomeEnvelope = PartialContractEnvelope | WorldFailureReceipt;

type ContractReceiptInput = Omit<PartialContractEnvelope, "admitted"> &
  Readonly<{ facts?: readonly JournalEntry[]; reused?: string }>;
export type AdmissionWitness = Readonly<{ bytes: string; reused: boolean }>;
export function witnessDecision(known: AdmissionWitness | undefined, incoming: AdmissionWitness) {
  if (known === undefined) return "replace";
  if (known.bytes !== incoming.bytes) return "conflict";
  return known.reused && !incoming.reused ? "replace" : "keep";
}
const publicationWitness = Symbol("canonical admission witness");
type NativeAdmissionEvidence = AdmissionEvidence & Readonly<{ [publicationWitness]?: string }>;

type InvocationFailure = Readonly<{ error: unknown; contract?: ContractId }>;

export function invocationDiagnostics(effects: readonly InvocationEffect[], primary?: ContractId): Diagnostics {
  const warnings: string[] = [];
  const errors: string[] = [];
  let retryable = true;
  for (const effect of effects) {
    if (effect.kind !== "warning" && effect.kind !== "error") continue;
    const diagnostic = effect.contract === primary ? effect.diagnostic : `${effect.contract}: ${effect.diagnostic}`;
    if (effect.kind === "warning") warnings.push(diagnostic);
    else {
      errors.push(diagnostic);
      retryable &&= effect.retryable === true;
    }
  }
  return { ...(warnings.length === 0 ? {} : { warnings }), ...requiredDiagnostics(errors, retryable) };
}

function requiredDiagnostics(errors: readonly string[], retryable: boolean): Diagnostics {
  const [first, ...rest] = errors;
  return first === undefined ? {} : { errors: [first, ...rest], ...(retryable ? { retryable: true } : {}) };
}

function mergeDiagnostics(...sources: readonly Diagnostics[]): Diagnostics {
  const warnings = sources.flatMap((source) => source.warnings ?? []);
  const errors = sources.flatMap((source) => source.errors ?? []);
  return {
    ...(warnings.length === 0 ? {} : { warnings }),
    ...requiredDiagnostics(
      errors,
      sources.every((source) => source.errors === undefined || source.retryable === true),
    ),
  };
}

function uniqueLeaves<Leaf extends object>(leaves: readonly Leaf[]): Leaf[] {
  return [
    ...new Map(
      leaves.map((leaf) => [
        JSON.stringify(Object.entries(leaf).sort(([left], [right]) => left.localeCompare(right))),
        leaf,
      ]),
    ).values(),
  ];
}

function ownerScope(owner: ContractId | undefined, addressed: ContractId | undefined) {
  return owner === addressed || owner === undefined ? {} : { contractId: owner };
}

function admissionEvidence(fact: JournalEntry, primary: ContractId | undefined, reused: boolean): AdmissionEvidence {
  const base = ownerScope(fact.contract, primary);
  switch (fact.kind) {
    case "deliver":
      return { ...base, kind: fact.kind, ...compactDelivery(fact.data, reused) };
    case "reintegrated":
      return { ...base, kind: fact.kind, integration: fact.data.snapshot, predecessor: fact.data.predecessor };
    case "attestation":
      return {
        ...base,
        kind: fact.kind,
        ...(fact.data.gate === "verified" ? { requirement: fact.data.requirement, verdict: fact.data.verdict } : {}),
      };
    default:
      return { ...base, kind: fact.kind };
  }
}

function confirmedEvidence(snapshot: InvocationSnapshot, primary: ContractId | undefined) {
  const effects: NonNullable<PartialContractEnvelope["effects"]>[number][] = snapshot.effects.flatMap((record) =>
    record.kind === "movement" ? [{ ...record.effect, ...ownerScope(record.contract, primary) }] : [],
  );
  const stopped: NonNullable<ContinuationReport["stopped"]>[number][] = [];
  for (const [contractId, placement] of snapshot.placements) {
    if (contractId === primary) continue;
    if (placement.placed) effects.push({ ...placement, contractId });
    else stopped.push(compactContinuationStop(contractId, placement));
  }
  const placement = primary === undefined ? undefined : snapshot.placements.get(primary);
  return {
    ...(effects.length === 0 ? {} : { effects }),
    ...(placement === undefined ? {} : { placement }),
    ...(stopped.length === 0 ? {} : { continuation: { stopped } }),
    ...(primary === undefined ? {} : snapshot.verification.get(primary)),
  };
}

export function recoverySnapshots(records: readonly InvocationEffect[], contract?: ContractId) {
  const recoveries = records.flatMap((record) =>
    record.kind === "recovery" ? [{ snapshot: record.snapshot, ...ownerScope(record.contract, contract) }] : [],
  );
  return recoveries.length === 0 ? {} : { recoverySnapshots: uniqueLeaves(recoveries) };
}

export function finishInvocation<Answer extends ContractConclusion & Readonly<{ contractId?: ContractId }>>(
  snapshot: InvocationSnapshot,
  conclusion: Answer | InvocationFailure,
  signal?: AbortSignal,
): Answer {
  const contract = "error" in conclusion ? conclusion.contract : conclusion.contractId;
  const diagnostics = invocationDiagnostics(snapshot.effects, contract);
  const recoveries = recoverySnapshots(snapshot.effects, contract);
  if ("error" in conclusion || conclusion.kind === "refused" || conclusion.kind === "retry") {
    const confirmed = confirmedEvidence(snapshot, contract);
    const evidence = {
      ...confirmed,
      ...mergeDiagnostics(diagnostics, trailingDiagnostics({ kind: "contract", ...confirmed })),
      ...recoveries,
    };
    const { facts, reused } = snapshot;
    const empty = facts.length === 0 && reused === undefined && Object.keys(evidence).length === 0;
    const receipt = { ...contractReceipt(contract, evidence), facts, ...(reused === undefined ? {} : { reused }) };
    if ("error" in conclusion) {
      const { error } = conclusion;
      const cancelled = signal?.aborted ? error === signal.reason : errorCategory(error) === "aborted";
      throw cancelled && empty ? error : withOutcomeReceipt(error, receipt, signal);
    }
    if (!empty) throw withOutcomeReceipt(new Error("non-admission followed confirmed invocation effects"), receipt);
  }
  return Object.assign(
    conclusion,
    recoveries,
    mergeDiagnostics(conclusion, diagnostics, trailingDiagnostics(conclusion)),
  );
}

function contractReceipt(
  contractId: ContractId | undefined,
  evidence: Omit<PartialContractEnvelope, "kind" | "contractId">,
): PartialContractEnvelope {
  return { kind: "contract", ...(contractId === undefined ? {} : { contractId }), ...evidence };
}

declare module "../errors.js" {
  interface KeiyakuError {
    readonly outcome?: PartialOutcomeEnvelope;
    readonly spawn?: SpawnResult;
    readonly tell?: AkumaTellResult;
  }
  interface KeiyakuErrorOptions {
    readonly outcome?: PartialOutcomeEnvelope | undefined;
    readonly spawn?: SpawnResult | undefined;
    readonly tell?: AkumaTellResult | undefined;
  }
}
function contractBoundaryError(error: unknown): KeiyakuError {
  if (
    error instanceof KeiyakuError &&
    !isKeiyakuError(error, "authority-corruption") &&
    !isKeiyakuError(error, "settings")
  )
    return error;
  return new KeiyakuError(errorCategory(error), errorDiagnostic(error), { cause: error });
}

export function validated<Value>(phase: () => Value): Value {
  try {
    return phase();
  } catch (error) {
    throw contractBoundaryError(error);
  }
}
export async function readContractValue<Value>(operation: () => Promise<Value>): Promise<Value> {
  try {
    return await operation();
  } catch (error) {
    throw contractBoundaryError(error);
  }
}
function errorDiagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function scopeLeaves<Leaf extends Readonly<{ contractId?: ContractId }>>(
  leaves: readonly Leaf[] | undefined,
  owner: ContractId | undefined,
  addressed: ContractId | undefined,
): Leaf[] {
  return (leaves ?? []).map(
    ({ contractId, ...leaf }) => ({ ...leaf, ...ownerScope(contractId ?? owner, addressed) }) as Leaf,
  );
}

function mergeAdmissions(
  previous: PartialContractEnvelope,
  incoming: ContractReceiptInput,
  addressed: ContractId | undefined,
) {
  const facts = new Map<string, Readonly<{ fact: JournalEntry; bytes: string; reused: boolean }>>();
  const opaque: AdmissionEvidence[] = [];
  let conflict = false;
  const retain = (bytes: string, reused: boolean) => {
    const fact = decodeJournal(bytes)[0]!;
    const key = publicationKey(fact);
    const next = { fact, bytes, reused };
    const decision = witnessDecision(facts.get(key), next);
    if (decision === "conflict") conflict = true;
    else if (decision === "replace") facts.set(key, next);
  };
  for (const leaf of previous.admitted ?? []) {
    const bytes = (leaf as NativeAdmissionEvidence)[publicationWitness];
    if (bytes !== undefined) retain(bytes, leaf.kind === "deliver" && leaf.admission === "reused");
    else {
      // Caller-supplied wire evidence has no native identity.
      const { contractId, ...value } = leaf;
      opaque.push({ ...value, ...ownerScope(contractId ?? previous.contractId, addressed) });
    }
  }
  if (incoming.reused !== undefined) retain(incoming.reused, true);
  for (const fact of incoming.facts ?? []) retain(encodeEntry(fact), false);
  const admitted = Object.freeze([
    ...opaque,
    ...Array.from(facts.values(), ({ fact, bytes, reused }) =>
      Object.freeze(
        Object.defineProperty(admissionEvidence(fact, addressed, reused), publicationWitness, { value: bytes }),
      ),
    ),
  ]);
  return { admitted, conflict };
}

function mergePlacementEvidence(
  previous: PartialContractEnvelope,
  current: PartialContractEnvelope,
  addressed: ContractId | undefined,
  peer: ContractId | undefined,
) {
  const stopped = [...(previous.continuation?.stopped ?? [])];
  const effects = scopeLeaves(previous.effects, previous.contractId, addressed);
  const placement = previous.placement;
  if (peer !== undefined && placement !== undefined) {
    if (placement.placed) effects.push({ ...placement, contractId: peer });
    else stopped.push(compactContinuationStop(peer, placement));
  }
  effects.push(...scopeLeaves(current.effects, current.contractId, addressed));
  stopped.push(...(current.continuation?.stopped ?? []));
  return { effects: uniqueLeaves(effects), stopped: uniqueLeaves(stopped) };
}

function mergeContractReceipts(previous: PartialContractEnvelope, current: ContractReceiptInput) {
  const addressed = current.contractId ?? previous.contractId;
  const { admitted, conflict } = mergeAdmissions(previous, current, addressed);
  const peer = ownerScope(previous.contractId, addressed).contractId;
  const prior = peer === undefined ? previous : undefined;
  const { effects, stopped } = mergePlacementEvidence(previous, current, addressed, peer);
  const diagnostics = mergeDiagnostics(previous, current);
  const recoveries = uniqueLeaves([
    ...scopeLeaves(previous.recoverySnapshots, previous.contractId, addressed),
    ...scopeLeaves(current.recoverySnapshots, current.contractId, addressed),
  ]);
  const placement = current.placement ?? prior?.placement;
  const { snapshot, checks } = current.snapshot !== undefined ? current : (prior ?? current);
  return {
    conflict,
    outcome: contractReceipt(addressed, {
      ...(admitted.length === 0 ? {} : { admitted }),
      ...(effects.length === 0 ? {} : { effects }),
      ...diagnostics,
      ...(recoveries.length === 0 ? {} : { recoverySnapshots: recoveries }),
      ...(placement === undefined ? {} : { placement }),
      ...(stopped.length === 0 ? {} : { continuation: { stopped } }),
      ...(snapshot === undefined ? {} : { snapshot }),
      ...(checks === undefined ? {} : { checks }),
    }),
  };
}

export function withOutcomeReceipt(
  error: unknown,
  receipt: ContractReceiptInput | WorldFailureReceipt,
  signal?: AbortSignal,
): KeiyakuError {
  const previous = error instanceof KeiyakuError ? error.outcome : undefined;
  const { conflict, outcome } =
    receipt.kind === "contract"
      ? mergeContractReceipts(previous?.kind === "contract" ? previous : { kind: "contract" }, receipt)
      : { conflict: false, outcome: receipt };
  if (!conflict) return attachErrorEvidence(error, { outcome }, signal);
  const options = { cause: error, outcome };
  return authorityCorruptionError("conflicting invocation receipt", options);
}

/** Confirmed birth is attached without mutating a shared or frozen native failure. */
export function withSpawnFailureReceipt(reason: unknown, spawn: SpawnResult, signal?: AbortSignal): KeiyakuError {
  return attachErrorEvidence(reason, { spawn }, signal);
}

export function classifyThrown(name: string | undefined, error: unknown): "refused" | "usage" | "failed" {
  if (name === "spawn" && error instanceof KeiyakuError && error.spawn?.kind === "failed") return "failed";
  if (
    isKeiyakuError(error, "akuma-address") ||
    isKeiyakuError(error, "akuma-not-born") ||
    isKeiyakuError(error, "akuma-workdir-missing") ||
    isKeiyakuError(error, "contract-document") ||
    (name === "spawn" && isKeiyakuError(error, "akuma-name"))
  )
    return "refused";
  return errorCategory(error) === "invalid-input" ? "usage" : "failed";
}

// Cause and diagnostics have dedicated projections; native answer text is not a failure receipt.
type FailureReceiptKey = Exclude<keyof KeiyakuErrorOptions, "cause" | "diagnostic" | "answer">;
const failureKeys = [
  "next",
  "outcome",
  "spawn",
  "tell",
  "kill",
  "frozenWorkdir",
  "reset",
  "code",
  "id",
  "refusal",
  "akumaName",
  "searched",
  "reason",
  "absent",
  "path",
  "coordinate",
] as const satisfies readonly FailureReceiptKey[];
export type FailureReceipt = Readonly<{
  category: KeiyakuErrorCategory;
  diagnostic: string;
  causeClass?: string;
  causeDiagnostic?: string;
  disposition: ReturnType<typeof classifyThrown>;
}> &
  Pick<KeiyakuError, FailureReceiptKey>;

function presentEvidence<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(keys.flatMap((key) => (source[key] === undefined ? [] : [[key, source[key]]]))) as Pick<
    T,
    K
  >;
}

export function failureReceipt(error: unknown, verb?: string, signal?: AbortSignal): FailureReceipt {
  let cause = error;
  while (
    cause instanceof KeiyakuError &&
    (cause.code === "akuma-kill" ||
      (cause.constructor === KeiyakuError &&
        (cause.code === undefined || (cause.cause instanceof KeiyakuError && cause.code === cause.cause.code))))
  )
    cause = cause.cause;
  return {
    disposition: classifyThrown(verb, error),
    category: errorCategory(error, signal),
    diagnostic: errorDiagnostic(error),
    ...(cause instanceof Error ? { causeClass: cause.name, causeDiagnostic: cause.message } : {}),
    ...(error instanceof KeiyakuError ? presentEvidence(error, failureKeys) : {}),
  };
}
