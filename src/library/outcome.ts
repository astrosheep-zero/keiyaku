/** @architectureCompositionRoot */
import { authorityCorruptionError } from "../core/facts/errors.js";
import {
  attachErrorEvidence,
  isKeiyakuError,
  KeiyakuError,
  errorCategory,
  type KeiyakuErrorCategory,
} from "../errors.js";
import { z } from "zod";
import type { ContractId, JournalEntry, SnapshotId } from "../core/facts/types.js";
import { decodeJournal, encodeEntry } from "../core/facts/codec.js";
import type { Effect as ReconciliationEffect, ReconcileLag } from "../git/reconcile.js";
import type { ContractFileLag } from "../contract-worktree.js";
import { contractIdSchema, snapshotIdSchema } from "../git/identity.js";
import { placementOutcome, type PlacementReceipt } from "../protocol/completion.js";
import { compactDelivery } from "../protocol/result-leaves.js";
import { verificationAdmissionOutcome, type VerificationCheck } from "../protocol/verify.js";
import { publicationKey } from "../protocol/progress.js";

import type { WorldRoot } from "../world.js";
import type { ResetCounts, ResetIssue } from "./nuke.js";
import { compactContinuationStop, type ContinuationReport } from "./continuation.js";
import type { SpawnResult } from "./akuma-creation.js";
export { KeiyakuError, errorCategory } from "../errors.js";
import type { AkumaTellResult } from "../akuma/selection-observation.js";
import type { InvocationSnapshot } from "./invocation.js";

export type ContractVerb = "bind" | "amend" | "deliver" | "verify" | "review" | "deliver-preview" | "arc" | "abandon";

// Raw physical reports stay in the invocation's private custody. Only actionable leaves cross
// the result boundary; the same owner classification is used by reconcile and mutation results.
export type { ReconciliationEffect };
export type ReconciliationLag = ReconcileLag | ContractFileLag;
export type ReconcileLagScope = "none" | "reconciliation" | "placement" | "continuation";
function classifyReconcileLag(
  kind: ReconciliationLag["kind"],
): Readonly<{ scope: ReconcileLagScope; failure: boolean }> {
  switch (kind) {
    case "worktree-retained":
    case "unsealed-bytes":
      return { scope: "none", failure: false };
    case "worktree-follow-retained":
      return { scope: "continuation", failure: false };
    case "target-checkout-retained":
    case "target-workspace-retained":
      return { scope: "placement", failure: true };
    case "worktree-hook-failed":
    case "reconcile-failed":
    case "contract-file-failed":
      return { scope: "reconciliation", failure: true };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}
export function reconcileLagScope(lag: ReconciliationLag): ReconcileLagScope {
  return classifyReconcileLag(lag.kind).scope;
}
export function reconcileLagIsFailure(lag: ReconciliationLag): boolean {
  return classifyReconcileLag(lag.kind).failure;
}

const scoped = { contractId: contractIdSchema.exactOptional() };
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
  for (const dependent of result.continuation?.stopped ?? [])
    add(
      placementOutcome(dependent.reason),
      [dependent.contractId, dependent.reason, dependent.diagnostic].filter(Boolean).join(": "),
    );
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
    }>
  | Readonly<{ kind: "arc"; contractId?: ContractId; chapter: number }>;
export type MovementEffect =
  | Readonly<{ kind: "worktree-created" | "worktree-removed"; path: string }>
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
      if (effect.action === "followed")
        return { kind: "worktree-followed", path: effect.path, before: effect.before, after: effect.after };
      return { kind: effect.action === "created" ? "worktree-created" : "worktree-removed", path: effect.path };
    case "ref":
      return effect.before === effect.after
        ? undefined
        : { kind: "ref", name: effect.name, before: effect.before, after: effect.after };
    case "target-checkout":
      return { kind: effect.kind, path: effect.path, target: effect.target };
  }
}
export const recoverySnapshotSchema = z.strictObject({ ...scoped, snapshot: snapshotIdSchema }).readonly();
type ScopedEffect = (MovementEffect | Extract<PlacementReceipt, { placed: true }>) &
  Readonly<{ contractId?: ContractId }>;

export function acceptedOutcomeSchema<Fields extends z.ZodRawShape>(fields: Fields) {
  return z
    .strictObject({
      kind: z.literal("accepted"),
      contractId: contractIdSchema,
      warnings: z.array(z.string()).min(1).readonly().exactOptional(),
      recoverySnapshots: z.array(recoverySnapshotSchema).min(1).readonly().exactOptional(),
      ...fields,
    })
    .readonly();
}
type PartialContractEnvelope = Readonly<{
  kind: "contract";
  contractId?: ContractId;
  admitted?: readonly AdmissionEvidence[];
  placement?: PlacementReceipt;
  continuation?: ContinuationReport & Readonly<{ claimed?: never }>;
  effects?: readonly ScopedEffect[];
  recoverySnapshots?: readonly RecoverySnapshot[];
  snapshot?: SnapshotId;
  checks?: readonly VerificationCheck[];
}> &
  Diagnostics;
type WorldFailureReceipt = Readonly<{
  kind: "world";
  world?: WorldRoot;
  removed?: Partial<ResetCounts>;
  issues?: readonly ResetIssue[];
  contracts?: readonly import("./reconcile.js").RepoContractReconcileReport[];
}>;
export type PartialOutcomeEnvelope = PartialContractEnvelope | WorldFailureReceipt;

type ContractReceiptInput = Omit<PartialContractEnvelope, "admitted"> &
  Readonly<{ facts?: readonly JournalEntry[]; reused?: string }>;
const publicationWitness = Symbol("canonical admission witness");
type NativeAdmissionEvidence = AdmissionEvidence & Readonly<{ [publicationWitness]?: string }>;

export type InvocationFailure = Readonly<{ kind: "failed"; contract?: ContractId; error: unknown }>;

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

function leafKey(leaf: object): string {
  return JSON.stringify(Object.entries(leaf).sort(([left], [right]) => left.localeCompare(right)));
}

function uniqueLeaves<Leaf extends object>(leaves: readonly Leaf[]): Leaf[] {
  return [...new Map(leaves.map((leaf) => [leafKey(leaf), leaf])).values()];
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
    case "arc":
      return { ...base, kind: fact.kind, chapter: fact.data.seq };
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

export function project<Answer extends ContractConclusion & Readonly<{ contractId?: ContractId }>>(
  snapshot: InvocationSnapshot,
  conclusion: Answer | InvocationFailure,
  signal?: AbortSignal,
): Readonly<{ kind: "returned"; outcome: Answer }> | InvocationFailure {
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
      return {
        kind: "failed",
        error: cancelled && empty ? error : withOutcomeReceipt(error, receipt, signal),
      };
    }
    if (!empty) throw withOutcomeReceipt(new Error("non-admission followed confirmed invocation effects"), receipt);
  }
  return {
    kind: "returned",
    outcome: Object.assign(
      conclusion,
      recoveries,
      mergeDiagnostics(conclusion, diagnostics, trailingDiagnostics(conclusion)),
    ),
  };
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
function crossesBoundary(error: unknown): boolean {
  return (
    error instanceof KeiyakuError &&
    !isKeiyakuError(error, "authority-corruption") &&
    !isKeiyakuError(error, "settings")
  );
}

export function validated<Value>(phase: () => Value): Value {
  try {
    return phase();
  } catch (error) {
    if (crossesBoundary(error)) throw error;
    throw new KeiyakuError(errorCategory(error), errorDiagnostic(error), { cause: error });
  }
}
export async function readContractValue<Value>(operation: () => Promise<Value>): Promise<Value> {
  try {
    return await operation();
  } catch (error) {
    if (crossesBoundary(error)) throw error;
    throw new KeiyakuError(errorCategory(error), errorDiagnostic(error), { cause: error });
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
    const known = facts.get(key);
    if (known !== undefined && known.bytes !== bytes) conflict = true;
    else if (known === undefined || (known.reused && !reused)) facts.set(key, { fact, bytes, reused });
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
    else
      stopped.push({
        contractId: peer,
        reason: placement.reason,
        ...(placement.diagnostic === undefined ? {} : { diagnostic: placement.diagnostic }),
      });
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
    isKeiyakuError(error, "akuma-world-scope") ||
    isKeiyakuError(error, "arc-document") ||
    (name === "spawn" && isKeiyakuError(error, "akuma-name"))
  )
    return "refused";
  return errorCategory(error) === "invalid-input" ? "usage" : "failed";
}

const retainedKeys = ["next", "outcome", "spawn", "tell", "kill", "frozenWorkdir", "reset"] as const;
const ownerKeys = [
  "code",
  "id",
  "refusal",
  "akumaName",
  "searched",
  "reason",
  "absent",
  "path",
  "coordinate",
  "contract",
] as const;
type FailureDetails = Readonly<{
  category: KeiyakuErrorCategory;
  diagnostic: string;
  causeClass?: string;
  causeDiagnostic?: string;
}> &
  Pick<KeiyakuError, (typeof retainedKeys)[number]>;
export type FailureReceipt = FailureDetails &
  Readonly<{ disposition: ReturnType<typeof classifyThrown> }> &
  Pick<KeiyakuError, (typeof ownerKeys)[number]>;
export type FailureProjection = FailureDetails & Readonly<{ kind: "failed" }>;

function presentEvidence<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(keys.flatMap((key) => (source[key] === undefined ? [] : [[key, source[key]]]))) as Pick<
    T,
    K
  >;
}

export function failureReceipt(error: unknown, verb?: string): FailureReceipt {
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
    category: errorCategory(error),
    diagnostic: errorDiagnostic(error),
    ...(cause instanceof Error ? { causeClass: cause.name, causeDiagnostic: cause.message } : {}),
    ...(error instanceof KeiyakuError ? presentEvidence(error, [...retainedKeys, ...ownerKeys]) : {}),
  };
}

/** Compatibility projection for adapters migrating to FailureReceipt. */
export function projectFailure(error: unknown): FailureProjection {
  const receipt = failureReceipt(error);
  return {
    kind: "failed",
    ...presentEvidence(receipt, ["category", "diagnostic", "causeClass", "causeDiagnostic", ...retainedKeys]),
  };
}
