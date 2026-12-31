import type {
  Gate,
  KeiyakuError,
  KeiyakuErrorCategory,
  ReconcileCompletion,
  NukeResult,
  Repo,
  Kei,
  ContractWaitInput,
  ContractWaitResult,
  KanshiScopeInput,
  KanshiCountsReport,
} from "@astrosheep/keiyaku";

const countsInput: KanshiScopeInput = { world: null };
const countsResult: Promise<KanshiCountsReport> = (await import("@astrosheep/keiyaku")).Kanshi.of(countsInput).counts();
void countsResult;
declare const repo: Repo;
declare const handle: Kei;
const waitInput: ContractWaitInput = { contracts: ["kei/consumer"], timeoutMs: 0 };
const waitResult: Promise<ContractWaitResult> = handle.wait({ timeoutMs: 0 });
const collectionWait: Promise<ContractWaitResult> = (await import("@astrosheep/keiyaku")).Keis.of(repo).wait(waitInput);
void [waitResult, collectionWait];

declare const error: KeiyakuError;
declare const repair: ReconcileCompletion;
declare const reset: NukeResult;
// Gate remains an ordinary string, not a brand or a closed vocabulary.
const customGate: Gate = "security-audited";
const arbitraryGate: Gate = "validated only when consumed";
const word: string = customGate;
const category: KeiyakuErrorCategory = error.category;
if (reset.kind === "refused") void reset.world;
if (reset.kind === "reset") void [reset.refs, reset.worktrees, reset.debts, reset.akumas, reset.warnings];
void repair.contractId;
void [word, arbitraryGate, category];
