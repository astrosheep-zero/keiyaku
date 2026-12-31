import { akumaLifecycle } from "../../akuma/heart/lifecycle.js";
import type {
  AkumaKanshiRow,
  BoardSection,
  ContractKanshiRow,
  DebtKanshiRow,
  KanshiReport,
  Unavailable,
} from "../../kanshi/report.js";
import { gateDisplayName, gateRejectionWord, requirementPosition, staleReasonLabel } from "./contract-observation.js";
import { akumaMark, contractBoardMark, debtMark } from "./marks.js";
import { ageText, agoText, type MarkTone } from "./terminal.js";

// Project the structural facts common to native reports and installed SDK vintages.
// Identities are display values here, and earlier requirements may lack positions or ids.
type NativeGate = NonNullable<ContractKanshiRow["gates"]>[number];
type DisplayRequirement<Problem> = Problem extends { requirement: string }
  ? Omit<Problem, "requirement"> & Readonly<{ requirement?: string }>
  : never;
type BoardUnmet = DisplayRequirement<NonNullable<NativeGate["unmet"]>[number]>;
type BoardGate = Pick<NativeGate, "gate" | "requirementCount"> & Readonly<{ unmet?: readonly BoardUnmet[] }>;

type ContractLink = Readonly<{ id: string; aliases?: readonly string[]; life?: AkumaKanshiRow["life"] }>;
type ContractRow = Pick<ContractKanshiRow, "title" | "delivered" | "deliveredAt" | "lastActivityAt"> &
  Readonly<{
    id: string;
    diffStat?: Pick<NonNullable<ContractKanshiRow["diffStat"]>, "insertions" | "deletions">;
    gates?: readonly BoardGate[];
    akumas?: readonly ContractLink[];
    prerequisites?: readonly Readonly<{
      contractId: string;
      state: NonNullable<ContractKanshiRow["prerequisites"]>[number]["state"];
    }>[];
  }>;

type NativeWork = Exclude<NonNullable<AkumaKanshiRow["work"]>, { kind: "unavailable" }>;
type NativeRequest = NonNullable<NativeWork["awaiting"]>["requests"][number];
type BoardWork =
  | Extract<AkumaKanshiRow["work"], { kind: "unavailable" }>
  | (Pick<NativeWork, "kind" | "turn" | "turnTiming"> &
      Readonly<{
        pending?: readonly unknown[];
        summary?: Pick<NonNullable<NativeWork["summary"]>, "text">;
        awaiting?: Readonly<{
          requests: readonly Pick<NativeRequest, "tool" | "action" | "resources">[];
          clipped?: true;
        }>;
        outcome?: Pick<NonNullable<NativeWork["outcome"]>, "verdict"> & Readonly<{ historyId: string }>;
      }>);
type AkumaRow = Pick<AkumaKanshiRow, "life" | "lifeAt" | "lastActivityAt" | "pending" | "warnings"> &
  Readonly<{
    id: string;
    aliases?: readonly string[];
    contract?: string;
    parentAlias?: string;
    parentAkumaId?: string;
    work?: BoardWork;
  }>;
type DebtRow = Pick<DebtKanshiRow, "title" | "priority" | "disposition"> &
  Readonly<{
    id: string;
    contract?: Readonly<{ kind: "associated"; contractId: string } | { kind: "unavailable" }>;
  }>;
type ContractSection = Pick<KanshiReport["contracts"], "warnings"> &
  (
    | Unavailable
    | Readonly<{
        counts: Readonly<{ delivered: number; undelivered: number }>;
        rows?: readonly ContractRow[];
        skipped?: number;
        dispatchPartial?: number;
        dispatchUnavailable?: true;
      }>
  );
type BoardReport = Pick<KanshiReport, "kind" | "observedAt"> &
  Readonly<{
    contracts: ContractSection;
    akumas: BoardSection<AkumaRow>;
    debts: BoardSection<DebtRow>;
  }>;

const UNMET_PRIORITY: Readonly<Record<BoardUnmet["state"], number>> = {
  unsatisfied: 0,
  stale: 1,
  "applicability-pending": 2,
  missing: 3,
};

function gateStateDetail(gate: string, problem: BoardUnmet, positions: readonly string[]): string {
  const prefix = positions.length === 0 ? "" : `${positions.join(", ")} `;
  switch (problem.state) {
    case "missing":
      return `${prefix}missing`;
    case "unsatisfied":
      return `${prefix}${gateRejectionWord(gate)}`;
    case "applicability-pending":
      return `${prefix}pending: ${problem.priorVerdict}`;
    case "stale": {
      const reason = staleReasonLabel(problem.staleReason);
      return `${prefix}stale${reason === undefined ? "" : `: ${reason}`}`;
    }
  }
}

function boardGateBox(unmet: readonly BoardUnmet[]): readonly ["!" | "~" | "?" | " ", MarkTone] {
  if (unmet.some(({ state }) => state === "unsatisfied")) return ["!", "error"];
  if (unmet.some(({ state }) => state === "stale")) return ["~", "warning"];
  if (unmet.some(({ state }) => state === "applicability-pending")) return ["?", "warning"];
  return [" ", "muted"];
}

function boardGateDetail(gate: string, requirementCount: number, unmet: readonly BoardUnmet[]): string | undefined {
  if (requirementCount <= 1 && unmet.length === 1) {
    const only = unmet[0]!;
    const position = requirementPosition(gate, only, requirementCount);
    if (only.state === "missing") return position;
    return gateStateDetail(gate, only, position === undefined ? [] : [position]);
  }
  const passed = requirementCount - unmet.length;
  if (passed === 0 && unmet.every(({ state }) => state === "missing")) return `0/${requirementCount}`;
  const groups = new Map<string, { problem: BoardUnmet; positions: string[] }>();
  const ordered = [...unmet].sort((left, right) => UNMET_PRIORITY[left.state] - UNMET_PRIORITY[right.state]);
  for (const problem of ordered) {
    const key =
      problem.state === "stale"
        ? `stale:${problem.staleReason ?? ""}`
        : problem.state === "applicability-pending"
          ? `pending:${problem.priorVerdict}`
          : problem.state;
    const position = requirementPosition(gate, problem, requirementCount);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { problem, positions: position === undefined ? [] : [position] });
    else if (position !== undefined) group.positions.push(position);
  }
  const parts = [
    ...(passed > 0 ? [`${passed}/${requirementCount}`] : []),
    ...[...groups.values()].map(({ problem, positions }) => gateStateDetail(gate, problem, positions)),
  ];
  return parts.join("; ");
}

type ProjectedGate = { box: "x" | " " | "!" | "~" | "?"; label: string; detail?: string; tone: MarkTone };

function projectBoardGate({ gate, requirementCount, unmet }: BoardGate): ProjectedGate {
  const label = gateDisplayName(gate, "verify");
  if (unmet === undefined || unmet.length === 0) return { box: "x", label, tone: "success" };
  const [box, tone] = boardGateBox(unmet);
  const detail = boardGateDetail(gate, requirementCount, unmet);
  return { box, label, tone, ...(detail === undefined ? {} : { detail }) };
}

export function contractBoardChecklist(row: ContractRow, observedAt: string) {
  const activityAge = agoText(row.lastActivityAt, observedAt);
  const delivered = row.delivered === true;
  const age = delivered ? agoText(row.deliveredAt, observedAt) : undefined;
  const deliver: ProjectedGate = {
    box: delivered ? "x" : " ",
    label: "deliver",
    tone: delivered ? "success" : "muted",
    ...(age !== undefined && age !== activityAge ? { detail: age } : {}),
  };
  const diff = row.diffStat;
  const diffStat = diff !== undefined && (diff.insertions !== 0 || diff.deletions !== 0) ? diff : undefined;
  return { activityAge, diffStat, gates: [deliver, ...(row.gates?.map(projectBoardGate) ?? [])] };
}

export function contractBoardLinks(links: readonly ContractLink[] = []) {
  return links.flatMap(({ id, aliases = [id], life }) =>
    life !== undefined && akumaLifecycle(life) === "settled"
      ? []
      : aliases.map((label) => ({ label, ...(life === undefined ? {} : { life }) })),
  );
}

function projectContractRow(row: ContractRow, observedAt: string, dispatchIncomplete: boolean) {
  const { activityAge, diffStat, gates } = contractBoardChecklist(row, observedAt);
  return {
    id: row.id,
    title: row.title ?? "title unavailable",
    mark: contractBoardMark(row, dispatchIncomplete),
    delivered: row.delivered === true,
    ...(diffStat === undefined ? {} : { diffStat }),
    ...(activityAge === undefined ? {} : { activityAge }),
    gates: gates.map(({ box, label, detail }) => ({ box, label, ...(detail === undefined ? {} : { detail }) })),
    akumas: contractBoardLinks(row.akumas),
    needs: row.prerequisites?.map(({ contractId: id, state }) => ({ id, state })) ?? [],
  };
}

function openAkumaFacts(sequence: number, timing: NativeWork["turnTiming"], observedAt: string): string[] {
  const facts = [`turn/${sequence}`];
  const { startedAt, lastActivityAt } = timing ?? {};
  if (startedAt !== undefined && Number.isFinite(Date.parse(startedAt))) {
    const elapsed = ageText(startedAt, observedAt);
    facts.push(elapsed === "0s" || elapsed === "now" ? "just started" : elapsed);
  }
  const activity = agoText(lastActivityAt ?? undefined, observedAt);
  if (lastActivityAt === null) facts.push("no activity yet");
  else if (activity !== undefined) facts.push(`active ${activity}`);
  return facts;
}

function idleAkumaFacts({ life, lifeAt, lastActivityAt, work }: AkumaRow, observedAt: string): string[] {
  const facts: string[] = [life];
  if (life !== "running") {
    const lifeAge = agoText(lifeAt, observedAt);
    const actAge = agoText(lastActivityAt, observedAt);
    if (lifeAge) facts.push(lifeAge);
    if (actAge && actAge !== lifeAge) facts.push(`active ${actAge}`);
  }
  if (work?.kind === "idle" && work.outcome) facts.push(`${work.outcome.verdict} ${work.outcome.historyId}`);
  return facts;
}

function projectOpenWork(work: Exclude<BoardWork, { kind: "unavailable" }>) {
  if (work.awaiting) {
    const { requests, clipped } = work.awaiting;
    const awaitingApproval = requests.slice(0, 3).map(({ tool, action, resources }, index, shown) => {
      const prefix = tool ? `${tool}: ` : "";
      const targets = resources.length ? ` (${resources.join(", ")})` : "";
      return `${prefix}${action}${targets}${clipped && index === shown.length - 1 ? " (clipped)" : ""}`;
    });
    if (awaitingApproval.length === 0)
      awaitingApproval.push(clipped ? "approval requested (clipped)" : "approval requested");
    return { awaitingApproval };
  }
  const text = work.summary?.text;
  if (!text) return {};
  const preview = text.startsWith("run $ ") ? text.slice(4) : text;
  return { preview, ...(preview.startsWith("$ ") ? { previewIsCommand: true } : {}) };
}

function akumaBoardWork(row: AkumaRow, observedAt: string) {
  const { work } = row;
  if (work?.kind !== "open" || work.turn === undefined) return { facts: idleAkumaFacts(row, observedAt) };
  return { facts: openAkumaFacts(work.turn.sequence, work.turnTiming, observedAt), ...projectOpenWork(work) };
}

function projectAkumaRow(row: AkumaRow, observedAt: string, mirrorAgentId?: string) {
  const { id, life, work, aliases = [], contract } = row;
  const [primary = id, ...others] = aliases;
  const pendingCount = (work?.kind !== "unavailable" ? work?.pending?.length : undefined) ?? row.pending ?? 0;
  const warnings = [...(row.warnings ?? [])];
  if (work?.kind === "unavailable") warnings.push(`work unavailable · ${work.diagnostic}`);
  const parent = row.parentAlias ?? row.parentAkumaId;
  return {
    id,
    primary,
    otherAliases: others.filter((name) => name !== primary),
    life,
    mark: akumaMark(life),
    ...akumaBoardWork(row, observedAt),
    pendingCount,
    ...(contract ? { contract } : {}),
    ...(parent ? { parent } : {}),
    ...(mirrorAgentId ? { mirrorAgentId } : {}),
    warnings,
  };
}

function projectDebtRow({ id, priority, title, disposition, contract }: DebtRow) {
  const association =
    contract?.kind === "associated"
      ? contract.contractId
      : contract?.kind === "unavailable"
        ? "contract association unavailable"
        : undefined;
  return {
    id,
    priority,
    title,
    disposition,
    mark: debtMark(disposition),
    ...(association ? { contract: association } : {}),
  };
}

function sectionMeta(section: ContractSection | BoardSection<unknown>) {
  const warnings = [...(section.warnings ?? [])];
  if (!("kind" in section)) return { status: "ok" as const, warnings };
  if (section.kind === "absent") return { status: "absent" as const, warnings };
  const { coordinate, diagnostic } = section;
  return {
    status: "unavailable" as const,
    diagnostic: coordinate ? `${coordinate} · ${diagnostic}` : diagnostic,
    warnings,
  };
}

function pagedSection<Row, Data>(section: BoardSection<Row>, project: (row: Row) => Data) {
  const meta = sectionMeta(section);
  if ("kind" in section) return { ...meta, rows: [] };
  const { rows, total, skipped, more } = section;
  return {
    ...meta,
    ...(total === undefined ? {} : { total }),
    ...(skipped === undefined ? {} : { skipped }),
    ...(more ? { more } : {}),
    rows: rows?.map(project) ?? [],
  };
}

export function projectKanshiBoardData(
  { observedAt, akumas, contracts, debts }: BoardReport,
  mirrorIds?: ReadonlyMap<string, string>,
) {
  const meta = sectionMeta(contracts);
  const contractSection = "kind" in contracts ? undefined : contracts;
  const { counts, skipped, dispatchPartial, dispatchUnavailable } = contractSection ?? {};
  const dispatchIncomplete = dispatchPartial !== undefined || dispatchUnavailable === true;
  return {
    present: true,
    observedAt,
    contracts: {
      ...meta,
      total: counts === undefined ? 0 : counts.delivered + counts.undelivered,
      ...(skipped === undefined ? {} : { skipped }),
      ...(dispatchPartial === undefined ? {} : { dispatchPartial }),
      rows: contractSection?.rows?.map((row) => projectContractRow(row, observedAt, dispatchIncomplete)) ?? [],
    },
    akumas: pagedSection(akumas, (row) => projectAkumaRow(row, observedAt, mirrorIds?.get(row.id))),
    debts: pagedSection(debts, projectDebtRow),
  };
}
