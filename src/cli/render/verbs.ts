import { isKeiyakuError } from "../../errors.js";
import type { ContractId, Guidance } from "../../index.js";
import { deliveryOwner } from "../../library/keiyaku-attribution.js";
import type { KeiyakuFor } from "../../library/keiyaku.js";
import {
  classifyVerb,
  type VerbCompletion,
  type VerbDisposition,
  type VerbInput,
  type VerbName,
  type VerbOutput,
} from "../../library/keiyaku-verbs.js";
import { KeiyakuError, failureReceipt, type FailureReceipt } from "../../library/outcome.js";
import {
  akumaWaitMemberText,
  historyText,
  killResultText,
  snapshotText,
  tellText,
  waitStateMark,
} from "./akuma-activity.js";
import { renderAkumaBoard, renderCallText, renderForkText, renderKillText } from "./akuma.js";
import { renderAkumaNameCatalogue, renderContractCatalogue } from "./catalog.js";
import { renderContractResult, type ContractResultName } from "./contract.js";
import { renderContractHistory } from "./contract-history.js";
import { gateDisplayName } from "./contract-observation.js";
import { renderDebtAdd, renderDebtList, renderDebtShow, renderDebtUpdate, renderDoctor } from "./debt.js";
import { renderKanshiText } from "./kanshi.js";
import { nukeConfirmationFacts, renderRefusal, renderStructuredRefusal } from "./refusal.js";
import { renderRegionText } from "./region.js";
import { renderSettingsText } from "./settings.js";
import { exactIndentedLines, formatNextCall, kindWords, safeText, type TextRenderContext } from "./terminal.js";
import { renderWhoami } from "./whoami.js";

type RenderVerbContext = TextRenderContext &
  Readonly<{ disposition?: VerbDisposition; failure?: FailureReceipt | undefined }>;

export function invocationAudience(
  name: VerbName,
  { environment, identity }: Pick<KeiyakuFor, "environment" | "identity">,
) {
  const owner =
    name === "ls" || name === "kanshi" || name === "status" ? deliveryOwner(environment, identity?.owner) : undefined;
  return { owner, actor: environment.KEIYAKU_ACTOR_ID };
}

function aliasSelector(selector: string | undefined): string | undefined {
  return selector?.startsWith("@") === true ? selector : undefined;
}

function missing(operation: string, contract: string | undefined): string {
  if (contract === undefined) return renderStructuredRefusal(operation, "contract missing");
  const id = contract as ContractId;
  return renderRefusal({ operation, contract: id, refusal: { kind: "contract-missing" } });
}

function actionFailure(name: string, failure: FailureReceipt, input: VerbInput<VerbName>): string | undefined {
  if (name === "spawn" && failure.spawn !== undefined)
    return renderCallText(failure.spawn, spawnPresentation(input as VerbInput<"spawn">), failure.diagnostic);
  if (failure.frozenWorkdir !== undefined)
    return renderStructuredRefusal(name, "input not admitted", [failure.diagnostic]);
  if (failure.tell !== undefined)
    return [`× ${name} failed`, tellText(failure.tell, undefined), `  reason ${safeText(failure.diagnostic)}`].join(
      "\n",
    );
  if (failure.kill !== undefined) {
    const alias = name === "kill" ? aliasSelector((input as VerbInput<"kill">).selector) : undefined;
    return [
      `× ${name} failed`,
      ...failure.kill.map((member) => killResultText(member.id, member.outcome, alias)),
      `  reason ${safeText(failure.diagnostic)}`,
    ].join("\n");
  }
  return undefined;
}

function baseChainReason(reason: string | undefined): string[] {
  return reason?.includes("base chain:") ? [`reason  ${reason}`] : [];
}

function akumaFailure(name: string, error: unknown): string | undefined {
  if (isKeiyakuError(error, "akuma-not-born") && error.id !== undefined)
    return renderStructuredRefusal(name, "Akuma not found", [`id  ${safeText(error.id)}`]);
  if (isKeiyakuError(error, "akuma-address") && error.refusal !== undefined) {
    const refusal = error.refusal;
    return refusal.kind === "akuma-alias-not-found"
      ? renderStructuredRefusal(name, "Akuma alias not found", [`alias  ${safeText(refusal.alias)}`])
      : renderStructuredRefusal(name, "invalid Akuma address", [`selector  ${safeText(refusal.selector)}`]);
  }
  if (isKeiyakuError(error, "akuma-observation") && error.id !== undefined && error.diagnostic !== undefined)
    return `× Akuma observation failed  ${safeText(error.id)} — ${safeText(error.diagnostic)}`;
  if (name === "spawn" && isKeiyakuError(error, "akuma-name") && error.searched !== undefined) {
    return renderStructuredRefusal("spawn", `${error.absent ? "Akuma not found" : error.reason} · ${error.akumaName}`, [
      ...(error.absent ? baseChainReason(error.reason) : []),
      ...error.searched.map((path) => `searched  ${path}`),
      ...(error.next === undefined ? [] : [`available  ${formatNextCall(error.next)}`]),
    ]);
  }
  return undefined;
}

function thrown(name: string, error: unknown, context: RenderVerbContext, input: VerbInput<VerbName>): string {
  const failure = context.failure ?? failureReceipt(error, name);
  const action = actionFailure(name, failure, input) ?? akumaFailure(name, error);
  if (action !== undefined) return action;
  if (isKeiyakuError(error, "usage")) return failure.diagnostic;
  if (name === "nuke" && error instanceof KeiyakuError && error.reset !== undefined) return renderNukeText(error.reset);
  return `× ${name} failed\n  reason  ${safeText(failure.diagnostic)}`;
}

function renderRegion(result: VerbOutput<"region">): string {
  if (result.kind === "contract-missing") return missing("region", result.id);
  if (result.kind === "contract-terminal")
    return renderRefusal({ operation: "region", contract: result.id, refusal: { kind: "terminal" } });
  return renderRegionText(result);
}

function contractWaitMemberText(member: Extract<VerbOutput<"wait">["members"][number], { contract: string }>): string {
  const { contract, state, title, gates } = member;
  const head = `${waitStateMark(state)} ${contract}  ${state}`;
  const verdicts = gates?.map(({ gate, current }) => `${gateDisplayName(gate)} ${kindWords(current)}`).join(" \u00b7 ");
  if (state === "waiting") return verdicts ? `${head} \u00b7 ${verdicts}` : head;
  return `${head}${title === undefined ? "" : ` \u00b7 ${safeText(title)}`}${verdicts ? `\n  ${verdicts}` : ""}`;
}

function renderWait(input: VerbInput<"wait">, result: VerbOutput<"wait">, context: RenderVerbContext): string {
  const selectedAlias = input.selectors.length === 1 ? aliasSelector(input.selectors[0]) : undefined;
  const incomplete =
    (context.disposition ?? classifyVerb("wait", { kind: "returned", value: result })) === "incomplete";
  const now = new Date(context.now ?? Date.now()).toISOString();
  const aliasWidth = Math.max(
    0,
    ...result.members.map((member) => ("alias" in member ? (member.alias?.length ?? 0) : 0)),
  );
  const rows = result.members.map((member) => {
    if ("contract" in member) return contractWaitMemberText(member);
    const render = (item: typeof member) =>
      akumaWaitMemberText(item, member.alias ?? selectedAlias, now, context.columns, aliasWidth);
    const { report } = member;
    if (report === undefined) return render(member);
    if (member.state === "running" && member.events !== undefined && !("reason" in member.events)) {
      const index = member.events.findIndex((entry) => entry.kind === "report" && entry.address === report.report);
      const entry = member.events[index];
      if (entry?.kind === "report") {
        const text = exactIndentedLines(report.text, "").join("\n");
        return render({ ...member, events: member.events.with(index, { ...entry, text }) });
      }
    }
    return [render(member), `  ${report.report}`, ...exactIndentedLines(report.text, "    ")].join("\n");
  });
  const states = new Map<string, number>();
  for (const { state } of result.members) states.set(state, (states.get(state) ?? 0) + 1);
  const summary = Array.from(states, ([state, count]) => `${count} ${state}`).join(" · ");
  const head =
    incomplete || rows.length > 1
      ? [
          `${incomplete ? "⧗ " : ""}${summary}${result.elapsedMs === undefined ? "" : ` after ${Math.floor(result.elapsedMs / 1000)}s`}`,
        ]
      : [];
  return [...head, ...rows].join("\n");
}

function renderHistory(query: VerbInput<"history">, result: VerbOutput<"history">): string {
  if (query.selector === undefined || query.selector.startsWith("kei/")) {
    if (result.kind === "contract-missing") return missing("history", result.contractId);
    if (result.kind === "contract-unknown-history")
      return `${result.contractId} has no matching history at ${"item" in query ? query.item : ""}`;
    if (result.kind !== "contract" && result.kind !== "contract-exact")
      throw new Error("Contract history returned a non-Contract result");
    return renderContractHistory(result, { ...(query.full === true ? { full: true } : {}) });
  }
  if (
    result.kind === "contract" ||
    result.kind === "contract-exact" ||
    result.kind === "contract-unknown-history" ||
    result.kind === "contract-missing"
  )
    throw new Error("Akuma history returned a non-Akuma result");
  const id = "item" in query ? query.item : undefined;
  const selectedAlias = aliasSelector(query.selector);
  return historyText(result, {
    ...(selectedAlias === undefined ? {} : { alias: selectedAlias }),
    ...(id === undefined ? {} : { id }),
    ...("since" in query && query.since !== undefined ? { since: query.since } : {}),
  });
}

function renderKill(input: VerbInput<"kill">, value: VerbOutput<"kill">): string {
  return renderKillText(value, aliasSelector(input.selector));
}

function spawnPresentation(input: VerbInput<"spawn">) {
  return { showCwd: input.workdir !== undefined || input.contract !== undefined };
}

function renderNukeText(result: VerbOutput<"nuke">, { confirm }: VerbInput<"nuke"> = {}): string {
  if (result.kind === "refused")
    return renderStructuredRefusal(
      "nuke",
      confirm === undefined ? "confirmation required" : "confirmation mismatch",
      nukeConfirmationFacts(result.world, confirm),
    );
  const verdict = result.kind === "reset" ? "\u2713 nuke" : result.retryable ? "? nuke retry" : "! nuke failed";
  return [
    confirm === undefined ? verdict : `${verdict}  ${confirm}`,
    ...(["refs", "worktrees", "debts", "akumas"] as const).flatMap((key) =>
      result[key] === undefined ? [] : [`  ${key} removed  ${result[key]}`],
    ),
    ...(result.kind === "failed" ? result.errors.map((error) => `  error  ${error}`) : []),
    ...(result.warnings ?? []).map((warning) => `  warning  ${warning}`),
  ].join("\n");
}

function renderReport(result: VerbOutput<"report">, context: TextRenderContext): string {
  const actor = context.actor === undefined ? "" : ` ${context.actor}`;
  return result.kind === "recorded" ? `recorded${actor} ${result.reportId}` : `refused report · ${result.reason}`;
}

function renderSurveil(input: VerbInput<"surveil">, result: VerbOutput<"surveil">): string {
  const state = input.off
    ? result.kind === "unchanged"
      ? "not surveilled"
      : "unsurveilled"
    : result.kind === "unchanged"
      ? "already surveilled"
      : "surveilled";
  return `${state} ${safeText(result.id)}`;
}

function isGuidance(result: VerbOutput<"show">): result is Guidance {
  return result.kind === "present" ? "guidance" in result : result.kind === "missing" && result.id.startsWith("kei/");
}

function renderShow(result: VerbOutput<"show">): string {
  if (!isGuidance(result)) return renderDebtShow(result);
  return result.kind === "present" ? result.guidance : missing("show", result.id);
}

function renderCatalogue(input: VerbInput<"ls">, result: VerbOutput<"ls">, context: RenderVerbContext): string {
  if (result.kind === "contract-catalogue") return renderContractCatalogue(result);
  if (result.kind === "akuma-name-catalogue") return renderAkumaNameCatalogue(result);
  if (result.kind === "debt-catalogue") return renderDebtList(result);
  return renderAkumaBoard(result, result.observedAt, {
    ...context,
    ...(input.mine === true ? { caller: context.actor ?? "external" } : {}),
  }).join("\n");
}

/** Render native completion values without observing the World or parsing output. */
export function renderVerb<K extends VerbName>(
  name: K,
  input: VerbInput<K>,
  completion: VerbCompletion<VerbOutput<K>>,
  context: RenderVerbContext,
): string {
  switch (name) {
    case "bind":
    case "amend":
    case "deliver":
    case "verify":
    case "review":
    case "abandon":
    case "reconcile":
      return renderContractResult(
        name,
        input as VerbInput<ContractResultName>,
        completion as VerbCompletion<VerbOutput<ContractResultName>>,
        context.disposition ?? classifyVerb(name, completion),
        context.failure,
      );
  }
  if (completion.kind === "threw") return thrown(name, completion.error, context, input);
  const value = completion.value;
  switch (name) {
    case "show":
      return renderShow(value as VerbOutput<"show">);
    case "settings":
      return renderSettingsText(value as VerbOutput<"settings">);
    case "whoami":
      return renderWhoami(value as VerbOutput<"whoami">);
    case "nuke":
      return renderNukeText(value as VerbOutput<"nuke">, input as VerbInput<"nuke">);
    case "region":
      return renderRegion(value as VerbOutput<"region">);
    case "ls":
      return renderCatalogue(input as VerbInput<"ls">, value as VerbOutput<"ls">, context);
    case "kanshi":
      return renderKanshiText(value as VerbOutput<"kanshi">, context);
    case "status": {
      const result = value as VerbOutput<"status">;
      const alias = aliasSelector((input as VerbInput<"status">).selector);
      return result.kind === "akuma"
        ? snapshotText(result, context, alias === undefined ? {} : { alias })
        : result.kind === "contract-missing"
          ? missing("status", result.id)
          : renderKanshiText(result, context);
    }
    case "spawn":
      return renderCallText(value as VerbOutput<"spawn">, spawnPresentation(input as VerbInput<"spawn">));
    case "fork":
      return renderForkText(value as VerbOutput<"fork">, input as VerbInput<"fork">);
    case "tell":
      return tellText(value as VerbOutput<"tell">, aliasSelector((input as VerbInput<"tell">).selector));
    case "kill":
      return renderKill(input as VerbInput<"kill">, value as VerbOutput<"kill">);
    case "wait":
      return renderWait(input as VerbInput<"wait">, value as VerbOutput<"wait">, context);
    case "history":
      return renderHistory(input as VerbInput<"history">, value as VerbOutput<"history">);
    case "report":
      return renderReport(value as VerbOutput<"report">, context);
    case "surveil":
      return renderSurveil(input as VerbInput<"surveil">, value as VerbOutput<"surveil">);
    case "debt.add":
    case "debt.addDocument":
      return renderDebtAdd(value as VerbOutput<"debt.add" | "debt.addDocument">);
    case "debt.update": {
      const query = input as VerbInput<"debt.update">;
      return renderDebtUpdate(query.debt, value as VerbOutput<"debt.update">);
    }
    case "debt.doctor":
      return renderDoctor(value as VerbOutput<"debt.doctor">);
    default:
      throw new Error(`No shared text renderer for ${name satisfies never}`);
  }
}
