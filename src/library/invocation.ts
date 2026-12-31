import { authorityCorruptionError } from "../core/facts/errors.js";
import { decodeJournal, encodeEntry } from "../core/facts/codec.js";
import type { ContractHead, ContractId, ContractState, JournalEntry } from "../core/facts/types.js";
import type { PrivateStateSeatCloseLag } from "../git/private-state-seat.js";
import type { ReconcileResult } from "../git/reconcile.js";
import type { Placed, PlacementReceipt } from "../protocol/completion.js";
import type { VerifyValue } from "../protocol/verify.js";
import {
  observeExecution,
  type ExecutionObservation,
  type ExecutionObserver,
} from "../protocol/execution-observation.js";
import {
  publicationKey,
  type ContractCheckpoint,
  type ExecutionStop,
  type ProtocolProgress,
  type VerificationResidue,
} from "../protocol/progress.js";
import type { SettlementReport } from "../settlement/settle.js";
import { withGitDecodeChannel, type GitDecodeChannel } from "../git/read-observation.js";
import type { RepositoryScope } from "../protocol/operations.js";
import type { LocalContractCompositionCapture } from "./contract-settings.js";
import {
  classifyReconcileLag,
  compactEffect,
  finishInvocation,
  witnessDecision,
  type AdmissionWitness,
  type ContractVerb,
  type InvocationEffect,
  type ReconciliationLag,
} from "./outcome.js";

type RecordedVerificationCheck = Parameters<ProtocolProgress["recordVerificationCheck"]>[2];

export type InvocationSnapshot = Readonly<{
  facts: readonly JournalEntry[];
  reused?: string;
  affected: readonly ContractId[];
  effects: readonly InvocationEffect[];
  placements: ReadonlyMap<ContractId, PlacementReceipt>;
  verification: ReadonlyMap<ContractId, Pick<VerifyValue, "snapshot" | "checks">>;
}>;

type ReconciliationRecord = Readonly<{
  effects?: ReconcileResult["effects"];
  lag?: readonly ReconciliationLag[];
}>;

/**
 * The one invocation accumulator. It exists before any admission-capable await, satisfies the lower
 * Protocol progress sink, and holds confirmed publication, placement and physical observations.
 */
export class InvocationAccumulator implements ProtocolProgress {
  // Canonical witness bytes are custody; observers receive detached, newly admitted facts.
  private readonly entries = new Map<string, AdmissionWitness>();
  private readonly admittedHeads = new Map<ContractId, ContractHead>();
  private readonly admittedCheckpoints = new Map<ContractId, ContractCheckpoint>();
  private readonly affectedContracts = new Set<ContractId>();
  private readonly records: InvocationEffect[] = [];
  private readonly placements = new Map<ContractId, PlacementReceipt>();
  private readonly verification = new Map<ContractId, Pick<VerifyValue, "snapshot" | "checks">>();
  private readonly reportedResidue = new WeakSet<object>();

  constructor(private readonly observer?: ExecutionObserver) {}

  binding() {
    for (const { bytes, reused } of this.entries.values()) {
      if (reused) continue;
      const fact = decodeJournal(bytes)[0]!;
      if (fact.kind === "bind") return fact;
    }
    return undefined;
  }

  observe(event: ExecutionObservation): void {
    observeExecution(this.observer, event);
  }

  /** A confirmed publication is retained even if folding or later physical work throws. */
  recordPublication(contract: ContractId, head: ContractHead, facts: readonly JournalEntry[]): void {
    const fresh = this.recordWitnesses(contract, facts, false);
    if (fresh || !this.admittedHeads.has(contract)) this.admittedHeads.set(contract, head);
  }

  private recordWitnesses(contract: ContractId, facts: readonly JournalEntry[], reused: boolean): boolean {
    const incoming = new Map<string, AdmissionWitness & Readonly<{ owner: ContractId }>>();
    for (const fact of facts) {
      const key = publicationKey(fact);
      const witness = { owner: fact.contract, bytes: encodeEntry(fact), reused };
      const decision = witnessDecision(incoming.get(key) ?? this.entries.get(key), witness);
      if (decision === "conflict") throw authorityCorruptionError("conflicting invocation receipt");
      if (decision === "replace") incoming.set(key, witness);
    }
    for (const [key, { owner, bytes }] of incoming) {
      this.entries.set(key, Object.freeze({ bytes, reused }));
      if (reused) continue;
      this.affectedContracts.add(owner);
      if (this.observer !== undefined)
        this.observe({ kind: "admitted", contractId: contract, fact: decodeJournal(bytes)[0]! });
    }
    return !reused && incoming.size > 0;
  }

  recordCheckpoint({ state, journal }: ContractCheckpoint): void {
    if (this.admittedHeads.get(state.id) === state.head) this.admittedCheckpoints.set(state.id, { state, journal });
  }

  recordDeliveryReuse(checkpoint: ContractCheckpoint, delivery: NonNullable<ContractState["delivery"]>): void {
    const { id, head } = checkpoint.state;
    if (head === null) throw new Error("reused delivery requires its witnessed journal head");
    this.recordWitnesses(id, [delivery], true);
    if (!this.admittedHeads.has(id)) this.admittedHeads.set(id, head);
    this.recordCheckpoint(checkpoint);
  }

  hasFact(fact: JournalEntry): boolean {
    const known = this.entries.get(publicationKey(fact));
    return known?.reused !== true && known?.bytes === encodeEntry(fact);
  }

  head(contract: ContractId): ContractHead | undefined {
    return this.admittedHeads.get(contract);
  }

  checkpoint(contract: ContractId): ContractCheckpoint | undefined {
    return this.admittedCheckpoints.get(contract);
  }

  recordResidue(contract: ContractId, residue: Parameters<ProtocolProgress["recordResidue"]>[1]): void {
    for (const failure of residue.seatClose ?? []) this.recordSeatClose(contract, failure);
  }

  recordVerification(
    contract: ContractId,
    snapshot: Parameters<ProtocolProgress["recordVerification"]>[1],
    result: VerificationResidue,
    coordinate?: Readonly<{ requirement: string; index: number }>,
  ): void {
    const context = [
      ...(snapshot === undefined ? [] : [`snapshot ${snapshot}`]),
      ...(coordinate === undefined ? [] : [`check ${coordinate.index}`, `requirement ${coordinate.requirement}`]),
    ];
    if (result.cleanup !== undefined)
      this.recordWarning(contract, [...context, `hook ${result.cleanup.name}`, result.cleanup.diagnostic].join(": "));
    if (result.leak !== undefined)
      this.recordWarning(contract, [...context, result.leak.path, result.leak.diagnostic].filter(Boolean).join(": "));
  }

  recordVerificationCheck(
    contract: ContractId,
    snapshot: Parameters<ProtocolProgress["recordVerificationCheck"]>[1],
    check: RecordedVerificationCheck,
  ): void {
    const checks = this.verification.get(contract)?.checks ?? [];
    this.verification.set(contract, { snapshot, checks: [...checks, check] });
  }

  placed(contract: ContractId): boolean {
    return this.placements.get(contract)?.placed === true;
  }

  recordCandidate(contract: ContractId, placement: PlacementReceipt | undefined): void {
    if (placement === undefined) this.placements.delete(contract);
    else this.placements.set(contract, placement);
  }

  recordCompletion(contract: ContractId, movement: Omit<Placed, "placed">): Placed {
    const retained = this.placements.get(contract);
    if (retained?.placed === true) return retained;
    const placement: Placed = { placed: true, ...movement };
    this.recordCandidate(contract, placement);
    return placement;
  }

  enrichCompletion(contract: ContractId, diff: string): Placed {
    const retained = this.placements.get(contract);
    if (retained?.placed !== true) throw new Error("cannot enrich an unconfirmed placement");
    const placement: Placed = { ...retained, diff };
    this.placements.set(contract, placement);
    return placement;
  }

  recordWarning(contract: ContractId, diagnostic: string): void {
    this.recordDiagnostic(contract, "warning", diagnostic);
  }

  /** Physical residue a continuation's dependent reconciliation observed. */
  recordPhysical(contract: ContractId, physical: ReconcileResult): void {
    this.recordReconciliation(contract, physical);
  }

  recordStop(stop: ExecutionStop): void {
    const diagnostic = `execution-stopped: ${stop.reason}: ${stop.diagnostic}`;
    if (
      !this.records.some(
        (record) => record.kind === "error" && record.contract === stop.contractId && record.diagnostic === diagnostic,
      )
    )
      this.recordDiagnostic(stop.contractId, "error", diagnostic);
  }

  /** Physical reconciliation observations: effects, lags, settlement, and worktree topology. */
  recordReconciliation(contract: ContractId, { effects = [], lag = [] }: ReconciliationRecord): void {
    for (const effect of effects) {
      if (this.reportedResidue.has(effect)) continue;
      this.reportedResidue.add(effect);
      this.affectedContracts.add(contract);
      if (effect.kind === "recovery-snapshot")
        this.records.push({ kind: "recovery", contract, snapshot: effect.snapshot });
      else {
        const movement = compactEffect(effect);
        if (movement !== undefined) this.records.push({ kind: "movement", contract, effect: movement });
      }
    }
    for (const issue of lag) {
      if (this.reportedResidue.has(issue)) continue;
      this.reportedResidue.add(issue);
      this.recordLag(contract, issue);
    }
  }

  recordSettlement(contract: ContractId, report: SettlementReport): void {
    for (const action of report.actions)
      this.records.push({ kind: "movement", contract, effect: { kind: "debt-settled", debtId: action.debtId } });
    for (const lag of report.lags)
      this.recordDiagnostic(
        contract,
        "error",
        [lag.kind, lag.surface, lag.debtId, lag.path, lag.diagnostic].filter(Boolean).join(": "),
        lag.retryable === true,
      );
    for (const failure of report.seatClose ?? []) this.recordSeatClose(contract, failure);
  }

  snapshot(): InvocationSnapshot {
    const admissions = [...this.entries.values()];
    const reused = admissions.find((entry) => entry.reused)?.bytes;
    return {
      get facts() {
        return Object.freeze(
          decodeJournal(admissions.flatMap((entry) => (entry.reused ? [] : [entry.bytes])).join("")),
        );
      },
      ...(reused === undefined ? {} : { reused }),
      affected: Object.freeze([...this.affectedContracts]),
      effects: Object.freeze([...this.records]),
      placements: new Map(this.placements),
      verification: new Map(this.verification),
    };
  }

  private recordSeatClose(contract: ContractId, failure: PrivateStateSeatCloseLag): void {
    if (this.reportedResidue.has(failure)) return;
    this.reportedResidue.add(failure);
    this.recordDiagnostic(contract, "error", failure.diagnostic);
  }

  private recordDiagnostic(
    contract: ContractId,
    kind: "warning" | "error",
    diagnostic: string,
    retryable = false,
  ): void {
    this.records.push({ kind, contract, diagnostic, ...(retryable ? { retryable: true } : {}) });
  }

  private recordLag(contract: ContractId, lag: ReconciliationLag): void {
    const { scope, failure } = classifyReconcileLag(lag);
    if (scope !== "none") this.affectedContracts.add(contract);
    const diagnostic = [
      lag.kind,
      "path" in lag ? lag.path : undefined,
      "target" in lag ? lag.target : undefined,
      "targetContractId" in lag ? lag.targetContractId : undefined,
      "phase" in lag ? lag.phase : undefined,
      "name" in lag ? lag.name : undefined,
      "reason" in lag ? lag.reason : undefined,
      "diagnostic" in lag ? lag.diagnostic : undefined,
    ]
      .filter(Boolean)
      .join(": ");
    this.recordDiagnostic(
      contract,
      failure ? "error" : "warning",
      diagnostic,
      "retryable" in lag && lag.retryable === true,
    );
  }
}

export type ContractInvocation = Readonly<{
  scope: RepositoryScope;
  channel: GitDecodeChannel;
  progress: InvocationAccumulator;
  signal?: AbortSignal;
}>;
export type AddressedInvocation = ContractInvocation & Readonly<{ contractId: ContractId }>;

/** Retire the channel before finishing the answer with the invocation's confirmed evidence. */
export async function invokeContract<Answer extends Readonly<{ kind: string; contractId?: ContractId }>>(
  operation: ContractVerb,
  {
    scope,
    composition,
    contractId,
    observe,
  }: Readonly<{
    scope: RepositoryScope;
    composition: LocalContractCompositionCapture;
    contractId?: ContractId;
    observe?: ExecutionObserver | undefined;
  }>,
  run: (context: ContractInvocation) => Promise<Answer>,
): Promise<Answer> {
  const progress = new InvocationAccumulator(observe);
  let conclusion;
  try {
    conclusion = await withGitDecodeChannel(scope, async (channel) => {
      const signal = scope.signal;
      const answer = await run({ scope, channel, progress, ...(signal === undefined ? {} : { signal }) });
      if (
        answer.kind === "accepted" &&
        (answer.contractId === undefined || (operation !== "verify" && progress.head(answer.contractId) === undefined))
      )
        throw new Error("missing leading admission receipt");
      return answer;
    });
  } catch (error) {
    const contract = contractId ?? progress.binding()?.contract;
    conclusion = { error, ...(contract === undefined ? {} : { contract }) };
  }
  const snapshot = progress.snapshot();
  if (composition.onAdmittedFacts !== undefined) {
    const { facts } = snapshot;
    if (facts.length > 0) await composition.onAdmittedFacts(operation, facts);
  }
  return finishInvocation<Answer>(snapshot, conclusion, scope.signal);
}
