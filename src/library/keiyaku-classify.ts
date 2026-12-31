import type { AkumaKillResult, AkumaTellResult } from "../akuma/selection-observation.js";
import type { RegionRead } from "../kanshi/report.js";
import type {
  DebtAbsent,
  DebtShowResult,
  DebtDoctorReport,
  DebtMutationResult,
  DebtUpdateResult,
} from "../debt/index.js";
import type { ForkResult, SpawnResult } from "./akuma-creation.js";
import { waitDisposition, type InvocationWaitResult } from "./keiyaku-wait.js";
import type { VerbName, VerbOutput } from "./keiyaku-verbs.js";
import { classifyThrown, contractOutcomeDisposition } from "./outcome.js";

export type VerbDisposition = "accepted" | "incomplete" | "unsatisfied" | "refused" | "retryable" | "failed" | "usage";

export function verbDispositionIsError(disposition: VerbDisposition): boolean {
  return disposition !== "accepted" && disposition !== "incomplete" && disposition !== "unsatisfied";
}

export type VerbCompletion<O> = Readonly<{ kind: "returned"; value: O }> | Readonly<{ kind: "threw"; error: unknown }>;

type DebtNativeResult = DebtMutationResult | DebtUpdateResult | DebtShowResult | DebtDoctorReport | DebtAbsent;

function classifyDebt(result: DebtNativeResult): VerbDisposition {
  if (result.kind === "retry") return "retryable";
  if (result.kind === "refused" || result.kind === "absent" || result.kind === "missing") return "refused";
  return "issues" in result && (result.issues?.length ?? 0) > 0 ? "failed" : "accepted";
}

const akumaCallDisposition = {
  spawned: "accepted",
  forked: "accepted",
  failed: "failed",
  "provider-cannot-fork": "refused",
  "unknown-history": "refused",
} as const;

function classifyRegion(value: RegionRead): VerbDisposition {
  if (value.kind === "failed") return "failed";
  return value.kind === "contract-missing" || value.kind === "contract-terminal" ? "refused" : "accepted";
}

function classifyReconcile(result: VerbOutput<"reconcile">): VerbDisposition {
  switch (result.kind) {
    case "missing":
      return "refused";
    case "world-observation-failed":
      return "failed";
    case "akuma":
      return "accepted";
    case "contract":
      return result.errors === undefined ? "accepted" : result.retryable === true ? "retryable" : "failed";
    case "world": {
      if (result.errors !== undefined) return "failed";
      const stopped = result.contracts?.filter((item) => item.errors !== undefined) ?? [];
      return stopped.length === 0
        ? "accepted"
        : stopped.every((item) => item.retryable === true)
          ? "retryable"
          : "failed";
    }
  }
}

function classifyHistory(value: VerbOutput<"history">): VerbDisposition {
  return value.kind === "contract-missing" ||
    value.kind === "contract-unknown-history" ||
    value.kind === "akuma-unknown-history"
    ? "refused"
    : "accepted";
}

function classifyNuke(result: VerbOutput<"nuke">): VerbDisposition {
  if (result.kind === "refused") return "refused";
  return result.kind === "failed" ? (result.retryable ? "retryable" : "failed") : "accepted";
}

/** Classify the native completion without changing or reconstructing its evidence. */
export function classifyVerb<K extends VerbName>(name: K, completion: VerbCompletion<VerbOutput<K>>): VerbDisposition {
  if (completion.kind === "threw") return classifyThrown(name, completion.error);

  const value = completion.value;
  switch (name) {
    case "debt.add":
    case "debt.addDocument":
    case "debt.update":
    case "debt.doctor":
      return classifyDebt(value as DebtNativeResult);
    case "bind":
    case "amend":
    case "arc":
    case "deliver":
    case "verify":
    case "review":
    case "abandon": {
      return contractOutcomeDisposition(
        value as VerbOutput<"bind" | "amend" | "arc" | "deliver" | "verify" | "review" | "abandon">,
      );
    }
    case "spawn":
    case "fork":
      return akumaCallDisposition[(value as SpawnResult | ForkResult).kind];
    case "tell": {
      const tell = value as AkumaTellResult;
      return tell.kind === "failed" ? "failed" : tell.observation === "deadline" ? "incomplete" : "accepted";
    }
    case "kill":
      return (value as AkumaKillResult).results.some(
        ({ outcome }) => outcome === "unavailable" || outcome === "hung" || outcome === "untidy",
      )
        ? "failed"
        : "accepted";
    case "wait":
      return waitDisposition(value as InvocationWaitResult);
    case "history":
      return classifyHistory(value as VerbOutput<"history">);
    case "show": {
      const result = value as VerbOutput<"show">;
      if (result.kind === "present") return "accepted";
      return result.kind === "missing" ? "refused" : classifyDebt(result);
    }
    case "ls": {
      const result = value as VerbOutput<"ls">;
      return result.kind === "debt-catalogue" && "absent" in result ? "refused" : "accepted";
    }
    case "status": {
      const result = value as VerbOutput<"status">;
      return result.kind === "contract-missing" ? "refused" : result.kind === "contract-failed" ? "failed" : "accepted";
    }
    case "region":
      return classifyRegion(value as RegionRead);
    case "reconcile":
      return classifyReconcile(value as VerbOutput<"reconcile">);
    case "nuke":
      return classifyNuke(value as VerbOutput<"nuke">);
    case "report":
      return (value as VerbOutput<"report">).kind === "refused" ? "refused" : "accepted";
    case "surveil":
    case "whoami":
    case "settings":
    case "kanshi":
      return "accepted";
    default:
      throw new Error(`No completion classifier for ${name satisfies never}`);
  }
}
