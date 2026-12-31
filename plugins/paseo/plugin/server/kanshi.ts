import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type {
  CountsEvent,
  KanshiAkumaRowData,
  KanshiBoardData,
  KanshiContractRowData,
  KanshiCountsData,
  KanshiDebtRowData,
  KanshiGateData,
} from "../shared/kanshi-rpc.js";
import { loadInstalledKeiyakuSdk, type KanshiCountsReport, type KanshiReport, type KeiyakuSdk } from "./sdk.js";
import { raceAbort } from "./transport.js";

type BoardSection = KanshiReport["contracts" | "akumas" | "debts"];
type SectionRow<Section extends BoardSection> = NonNullable<Exclude<Section, { kind: string }>["rows"]>[number];
type ContractRow = SectionRow<KanshiReport["contracts"]>;
type AkumaRow = SectionRow<KanshiReport["akumas"]>;
type DebtRow = SectionRow<KanshiReport["debts"]>;
type BoardGate = NonNullable<ContractRow["gates"]>[number];

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function formatAge(at: string | undefined, now: string): string | undefined {
  if (!at) return undefined;
  const from = Date.parse(at);
  const to = Date.parse(now);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return undefined;
  const seconds = Math.max(0, Math.floor((to - from) / 1000));
  if (seconds === 0) return "0s";
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function formatAgo(at: string | undefined, now: string): string | undefined {
  const age = formatAge(at, now);
  if (age === undefined) return undefined;
  return age === "0s" ? "now" : `${age} ago`;
}

function gateLabel(gate: string): string {
  if (gate === "reviewed") return "review";
  if (gate === "verified") return "verify";
  return gate;
}

const STALE_REASON: Record<string, string> = {
  "snapshot-changed": "snapshot changed",
  "candidate-content-changed": "candidate changed",
};

const UNMET_ORDER = {
  unsatisfied: 0,
  stale: 1,
  "applicability-pending": 2,
  missing: 3,
};

function projectGate({ gate, requirementCount, unmet = [] }: BoardGate): KanshiGateData {
  const label = gateLabel(gate);
  const [first] = [...unmet].sort((a, b) => UNMET_ORDER[a.state] - UNMET_ORDER[b.state]);
  if (!first) return { box: "x", label };
  const box = first.state === "unsatisfied" ? "!" : first.state === "stale" ? "~" : first.state === "applicability-pending" ? "?" : " ";
  const passed = Math.max(0, requirementCount - unmet.length);
  const detailParts: string[] = [];
  if (requirementCount > 1 && (passed > 0 || first.state === "missing")) detailParts.push(`${passed}/${requirementCount}`);
  if (first.state === "unsatisfied") detailParts.push(gate === "reviewed" ? "rejected" : gate === "verified" ? "failed" : "unsatisfied");
  else if (first.state === "stale") {
    const reason = first.staleReason && STALE_REASON[first.staleReason];
    detailParts.push(reason ? `stale: ${reason}` : "stale");
  } else if (first.state === "applicability-pending") {
    detailParts.push(`pending: ${first.priorVerdict}`);
  }
  return { box, label, ...(detailParts.length > 0 ? { detail: detailParts.join("; ") } : {}) };
}

function akumaMarkFor(life: string): string {
  if (life === "running") return "●";
  if (life === "unborn") return "○";
  if (life === "hung") return "?";
  if (life === "asleep") return "✓";
  if (life === "killed") return "×";
  return "!";
}

function contractMarkFor(
  row: ContractRow,
  gates: readonly KanshiGateData[],
  akumas: Readonly<KanshiContractRowData["akumas"]>,
  dispatchIncomplete: boolean,
  akumasUnavailable: boolean,
): string {
  const hasBlocker = row.prerequisites?.some(({ state }) => state !== "unknown");
  if (!row.delivered) {
    if (akumas.length > 0) {
      if (akumas.some((item) => item.life === undefined || item.life === "running")) return "●";
      if (akumas.some((item) => item.life === "stranded" || item.life === "untidy" || item.life === "stillborn")) return "!";
      if (akumas.some((item) => item.life === "hung")) return "?";
    }
    if (dispatchIncomplete || (akumas.length > 0 && akumasUnavailable)) return "?";
    return hasBlocker ? "‖" : "○";
  }
  if (gates.some((gate) => gate.box === "!")) return "✗";
  if (hasBlocker) return "‖";
  if (gates.some((gate) => gate.box !== "x")) return "⧗";
  return "○";
}

function sectionMeta(section: BoardSection): Pick<KanshiBoardData["contracts"], "status" | "diagnostic" | "warnings"> {
  const warnings = [...section.warnings ?? []];
  if (!("kind" in section)) return { status: "ok", warnings };
  if (section.kind === "absent") return { status: "absent", warnings };
  const { coordinate, diagnostic } = section;
  return { status: "unavailable", diagnostic: coordinate ? `${coordinate} · ${diagnostic}` : diagnostic, warnings };
}

function projectContractRow(
  row: ContractRow,
  observedAt: string,
  dispatchIncomplete: boolean,
  akumasUnavailable: boolean,
  akumaLifeById: ReadonlyMap<string, string>,
): KanshiContractRowData {
  const { id, title = "title unavailable", delivered = false, diffStat } = row;
  const activityAge = formatAgo(row.lastActivityAt, observedAt);
  const deliverAge = delivered ? formatAgo(row.deliveredAt, observedAt) : undefined;
  const deliverGate: KanshiGateData = {
    box: delivered ? "x" : " ",
    label: "deliver",
    ...(deliverAge && deliverAge !== activityAge ? { detail: deliverAge } : {}),
  };
  const extraGates = row.gates?.map(projectGate) ?? [];

  const akumas: KanshiContractRowData["akumas"] = [];
  for (const link of row.akumas ?? []) {
    const life = link.life ?? akumaLifeById.get(link.id);
    if (!akumasUnavailable && (life === "asleep" || life === "killed" || life === "stillborn")) continue;
    for (const label of link.aliases ?? [link.id]) {
      akumas.push({ label, ...(life && life !== "running" ? { life } : {}) });
    }
  }

  return {
    id,
    title,
    mark: contractMarkFor(row, extraGates, akumas, dispatchIncomplete, akumasUnavailable),
    delivered,
    ...(diffStat ? { diffStat } : {}),
    ...(activityAge ? { activityAge } : {}),
    gates: [deliverGate, ...extraGates],
    akumas,
    needs: row.prerequisites?.map(({ contractId: id, state }) => ({ id, state })) ?? [],
  };
}

function projectAkumaRow(
  row: AkumaRow,
  observedAt: string,
  mirrorAgentId?: string,
): KanshiAkumaRowData {
  const { id, life, work, aliases = [], contract } = row;
  const primary = aliases[0] ?? id;
  const otherAliases = aliases.slice(1).filter((name) => name !== primary);
  const pendingCount = (work?.kind !== "unavailable" ? work?.pending?.length : undefined) ?? row.pending ?? 0;

  const facts: string[] = [];
  let preview: string | undefined;
  let previewIsCommand: boolean | undefined;
  let awaitingApproval: string[] | undefined;
  if (work?.kind === "open" && work.turn) {
    facts.push(`turn/${work.turn.sequence}`);
    const timing = work.turnTiming;
    const elapsed = formatAge(timing?.startedAt, observedAt);
    if (elapsed !== undefined) facts.push(elapsed === "0s" ? "just started" : elapsed);
    if (timing?.lastActivityAt === null) {
      facts.push("no activity yet");
    } else {
      const act = formatAgo(timing?.lastActivityAt, observedAt);
      if (act !== undefined) facts.push(`active ${act}`);
    }

    const { awaiting } = work;
    if (awaiting) {
      awaitingApproval = awaiting.requests.slice(0, 3).map(({ tool, action, resources }, i, shown) => {
        const prefix = tool ? `${tool}: ` : "";
        const targets = resources.length ? ` (${resources.join(", ")})` : "";
        const clipped = awaiting.clipped && i === shown.length - 1 ? " (clipped)" : "";
        return `${prefix}${action}${targets}${clipped}`;
      });
      if (!awaitingApproval.length) awaitingApproval.push(awaiting.clipped ? "approval requested (clipped)" : "approval requested");
    } else {
      const rawText = work.summary?.text;
      if (rawText) {
        preview = rawText.startsWith("run $ ") ? rawText.slice(4) : rawText;
        previewIsCommand = preview.startsWith("$ ");
      }
    }
  } else {
    facts.push(life);
    if (life !== "running") {
      const lifeAge = formatAgo(row.lifeAt, observedAt);
      const actAge = formatAgo(row.lastActivityAt, observedAt);
      if (lifeAge) facts.push(lifeAge);
      if (actAge && actAge !== lifeAge) facts.push(`active ${actAge}`);
    }
    if (work?.kind === "idle" && work.outcome) facts.push(`${work.outcome.verdict} ${work.outcome.historyId}`);
  }

  const warnings = [...row.warnings ?? []];
  if (work?.kind === "unavailable") warnings.push(`work unavailable · ${work.diagnostic}`);
  const parent = row.parentAlias ?? row.parentAkumaId;

  return {
    id,
    primary,
    otherAliases,
    life,
    mark: akumaMarkFor(life),
    facts,
    pendingCount,
    ...(preview ? { preview } : {}),
    ...(previewIsCommand ? { previewIsCommand } : {}),
    ...(awaitingApproval ? { awaitingApproval } : {}),
    ...(contract ? { contract } : {}),
    ...(parent ? { parent } : {}),
    ...(mirrorAgentId ? { mirrorAgentId } : {}),
    warnings,
  };
}

function projectDebtRow({ id, priority, title, disposition, contract }: DebtRow): KanshiDebtRowData {
  const association = contract?.kind === "associated" ? contract.contractId
    : contract?.kind === "unavailable" ? "contract association unavailable" : undefined;
  return {
    id,
    priority,
    title,
    disposition,
    mark: disposition === "blocked" ? "‖" : "○",
    ...(association ? { contract: association } : {}),
  };
}

async function resolveCwd(cwd: string): Promise<string | null> {
  try {
    return await realpath(cwd);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function resolveScope(sdk: KeiyakuSdk, realCwd: string | null) {
  if (!realCwd || !sdk.Kanshi || !sdk.World || !sdk.Repo) return null;
  const repo = await sdk.Repo.at(realCwd).catch((error: unknown) => {
    if (errorCode(error) !== "no-git-world") throw error;
    return undefined;
  });
  const located = await sdk.World.locate(repo ? { cwd: realCwd, repositoryRoot: repo.root } : realCwd);
  const world = located !== null && await sdk.World.established(located) ? located : null;
  if (world === null && repo === undefined) return null;
  return { world, ...(repo ? { repo } : {}) };
}

const absentCounts = (): KanshiCountsData => ({ present: false, contracts: 0, runningAkumas: 0, debts: 0 });

export async function readKanshiCounts(cwd: string): Promise<KanshiCountsData> {
  const realCwd = await resolveCwd(cwd);
  return realCwd === null ? absentCounts() : readResolvedCounts(realCwd);
}

async function readResolvedCounts(realCwd: string): Promise<KanshiCountsData> {
  const sdk = await loadInstalledKeiyakuSdk();
  const scope = await resolveScope(sdk, realCwd);
  if (!scope || !sdk.Kanshi) return absentCounts();
  const counts = await sdk.Kanshi.of(scope).counts();
  const unavailable: NonNullable<KanshiCountsData["unavailable"]> = [];
  const issues: string[] = [];
  function count(field: typeof unavailable[number], value: KanshiCountsReport["contracts" | "akuma" | "debts"]) {
    if (typeof value === "number") return value;
    unavailable.push(field);
    if (value.kind === "failed") issues.push(`${field}: ${value.failure.message}`);
    return 0;
  }
  const contracts = count("contracts", counts.contracts);
  const runningAkumas = count("runningAkumas", counts.akuma);
  const debts = count("debts", counts.debts);
  const hasWorld = scope.world !== null;
  const hasAny = hasWorld || contracts > 0 || runningAkumas > 0 || debts > 0 || issues.length > 0;
  return {
    present: hasAny,
    contracts,
    runningAkumas,
    debts,
    ...(unavailable.length ? { unavailable } : {}),
    ...(issues.length > 0 ? { issue: issues.join(" · ") } : {}),
  };
}

type Subscriber = Pick<PluginSubscriptionContext<CountsEvent>, "push" | "signal">;

export function createCountsHub(read = readResolvedCounts) {
  type Listener = { producer: Producer; send(event: CountsEvent): void };
  type Producer = {
    cwd: string;
    resolved: boolean;
    listeners: Set<Listener>;
    timer: ReturnType<typeof setInterval> | undefined;
    reading: boolean;
    latest: CountsEvent | undefined;
  };
  const canonical = new Map<string, Producer>();
  const pending = new Map<string, Producer>();
  const lifetime = new AbortController();
  const registry = (producer: Producer) => producer.resolved ? canonical : pending;
  const owns = (producer: Producer) => registry(producer).get(producer.cwd) === producer;

  // Only move a pending spelling or a producer that rechecked its own path.
  // An unrelated subscriber's lexical spelling cannot move a physical owner.
  function promote(producer: Producer, realCwd: string): Producer {
    registry(producer).delete(producer.cwd);
    const owner = canonical.get(realCwd);
    if (owner) {
      clearInterval(producer.timer);
      const moved = [...producer.listeners];
      for (const listener of moved) {
        listener.producer = owner;
        owner.listeners.add(listener);
      }
      producer.listeners.clear();
      if (owner.latest !== undefined) {
        for (const listener of moved) listener.send(owner.latest);
      }
      return owner;
    }
    producer.cwd = realCwd;
    producer.resolved = true;
    producer.latest = undefined;
    canonical.set(realCwd, producer);
    return producer;
  }

  async function poll(producer: Producer) {
    if (!producer.listeners.size) return;
    producer.timer ??= setInterval(() => void poll(producer), 10_000);
    if (producer.reading) return;
    producer.reading = true;
    const { cwd, resolved, listeners } = producer;
    let event: CountsEvent | undefined;
    try {
      const realCwd = await resolveCwd(cwd);
      if (!owns(producer) || !listeners.size) return;
      // A subscriber can already have promoted us while realpath was pending.
      if (!resolved && producer.resolved && realCwd !== producer.cwd) return;
      if (realCwd === null) {
        event = absentCounts();
      } else {
        if (!producer.resolved || realCwd !== producer.cwd) {
          const owner = promote(producer, realCwd);
          if (owner !== producer) {
            if (owner.latest === undefined) void poll(owner);
            return;
          }
        }
        event = await read(realCwd);
      }
    } catch (error) {
      event = { error: error instanceof Error ? error.message : String(error) };
    } finally {
      producer.reading = false;
      // Last release detaches the old audience even if a read cannot cancel.
      if (owns(producer)) {
        if (!producer.listeners.size) registry(producer).delete(producer.cwd);
        else if (!event || listeners !== producer.listeners) void poll(producer);
        else {
          producer.latest = event;
          for (const listener of listeners) listener.send(event);
        }
      }
    }
  }

  return {
    async subscribe(input: { cwd: string }, context: Subscriber) {
      const signal = AbortSignal.any([context.signal, lifetime.signal]);
      signal.throwIfAborted();
      const raw = isAbsolute(input.cwd) ? input.cwd : resolve(input.cwd);
      // A failed initial lookup stays subscribed. The poll reports the error.
      const realCwd = await resolveCwd(input.cwd).catch(() => undefined);
      signal.throwIfAborted();
      let producer = pending.get(raw);
      const resolved = typeof realCwd === "string";
      if (resolved) producer = producer ? promote(producer, realCwd) : canonical.get(realCwd);
      if (!producer) {
        producer = { cwd: realCwd ?? raw, resolved, listeners: new Set(), timer: undefined, reading: false, latest: undefined };
        registry(producer).set(producer.cwd, producer);
      }
      const listener: Listener = {
        producer,
        send(event) { void context.push(event).catch(release); },
      };
      function release() {
        signal.removeEventListener("abort", release);
        const active = listener.producer;
        if (!active.listeners.delete(listener) || active.listeners.size) return;
        clearInterval(active.timer);
        active.timer = undefined;
        if (active.reading) {
          active.listeners = new Set();
          active.latest = undefined;
        } else {
          registry(active).delete(active.cwd);
        }
      }
      signal.addEventListener("abort", release, { once: true });
      producer.listeners.add(listener);
      if (producer.latest !== undefined) listener.send(producer.latest);
      else void poll(producer);
      return release;
    },
    close() { lifetime.abort(); },
  };
}

export async function readKanshiBoard(
  cwd: string,
  peekMirror?: (world: string, akuId: string) => Promise<string | undefined>,
  visible?: (agentId: string, world: string, akuId: string) => Promise<boolean>,
): Promise<KanshiBoardData> {
  const observedAt = new Date().toISOString();
  const emptySection = { status: "absent" as const, warnings: [] as string[], rows: [] };
  const sdk = await loadInstalledKeiyakuSdk();
  const scope = await resolveScope(sdk, await resolveCwd(cwd));
  if (!scope || !sdk.Kanshi) {
    return {
      present: false,
      observedAt,
      contracts: { ...emptySection, total: 0 },
      akumas: emptySection,
      debts: emptySection,
    };
  }
  const report = await sdk.Kanshi.of(scope).board();
  const { observedAt: reportObservedAt, akumas, contracts, debts } = report;
  const akumaSection = "kind" in akumas ? undefined : akumas;
  const contractSection = "kind" in contracts ? undefined : contracts;
  const debtSection = "kind" in debts ? undefined : debts;
  const akumaRowsRaw = akumaSection?.rows ?? [];
  const akumaRows: KanshiAkumaRowData[] = [];
  const { world } = scope;
  // Navigation is optional. Bound the whole enrichment, including callers
  // whose client cannot cancel an exact-ID refresh.
  const signal = AbortSignal.timeout(1500);
  async function project(row: AkumaRow) {
    const id = row.id;
    let mirrorId: string | undefined;
    if (world && peekMirror && visible && !signal.aborted) {
      mirrorId = await raceAbort(signal, async () => {
        const agentId = await peekMirror(world, id);
        signal.throwIfAborted();
        return agentId && await visible(agentId, world, id) ? agentId : undefined;
      }).catch(() => undefined);
    }
    return projectAkumaRow(row, reportObservedAt, mirrorId);
  }
  for (let i = 0; i < akumaRowsRaw.length; i += 4) {
    akumaRows.push(...await Promise.all(akumaRowsRaw.slice(i, i + 4).map(project)));
  }
  const akumaLifeById = new Map(akumaRows.map((row) => [row.id, row.life]));
  const dispatchPartial = contractSection?.dispatchPartial;
  const dispatchIncomplete = dispatchPartial !== undefined || contractSection?.dispatchUnavailable === true;

  return {
    present: true,
    observedAt: reportObservedAt,
    contracts: {
      ...sectionMeta(contracts),
      total: contractSection ? contractSection.counts.delivered + contractSection.counts.undelivered : 0,
      ...(contractSection?.skipped !== undefined ? { skipped: contractSection.skipped } : {}),
      ...(dispatchPartial !== undefined ? { dispatchPartial } : {}),
      rows: contractSection?.rows?.map((row) =>
        projectContractRow(row, reportObservedAt, dispatchIncomplete, akumaSection === undefined, akumaLifeById),
      ) ?? [],
    },
    akumas: {
      ...sectionMeta(akumas),
      ...(akumaSection?.total !== undefined ? { total: akumaSection.total } : {}),
      ...(akumaSection?.skipped !== undefined ? { skipped: akumaSection.skipped } : {}),
      ...(akumaSection?.more ? { more: true } : {}),
      rows: akumaRows,
    },
    debts: {
      ...sectionMeta(debts),
      ...(debtSection?.total !== undefined ? { total: debtSection.total } : {}),
      ...(debtSection?.skipped !== undefined ? { skipped: debtSection.skipped } : {}),
      ...(debtSection?.more ? { more: true } : {}),
      rows: debtSection?.rows?.map(projectDebtRow) ?? [],
    },
  };
}