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
import { loadInstalledKeiyakuSdk, type KeiyakuSdk } from "./sdk.js";
import { raceAbort } from "./transport.js";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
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

const UNMET_ORDER: Record<string, number> = {
  unsatisfied: 0,
  stale: 1,
  "applicability-pending": 2,
  missing: 3,
};

function projectGate(raw: Record<string, unknown>): KanshiGateData {
  const gate = asString(raw.gate) ?? "gate";
  const label = gateLabel(gate);
  const requirementCount = asNumber(raw.requirementCount) ?? 1;
  const unmet = Array.isArray(raw.unmet) ? raw.unmet.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined) : [];
  if (unmet.length === 0) return { box: "x", label };
  const states = unmet.map((item) => asString(item.state) ?? "missing");
  const box: KanshiGateData["box"] = states.includes("unsatisfied")
    ? "!"
    : states.includes("stale")
      ? "~"
      : states.includes("applicability-pending")
        ? "?"
        : " ";
  const passed = Math.max(0, requirementCount - unmet.length);
  const ordered = [...unmet].sort((a, b) => (UNMET_ORDER[asString(a.state) ?? "missing"] ?? 9) - (UNMET_ORDER[asString(b.state) ?? "missing"] ?? 9));
  const detailParts: string[] = [];
  if (requirementCount > 1 && passed > 0) detailParts.push(`${passed}/${requirementCount}`);
  if (requirementCount > 1 && passed === 0 && states.every((state) => state === "missing")) {
    return { box, label, detail: `0/${requirementCount}` };
  }
  const first = ordered[0];
  if (first) {
    const state = asString(first.state) ?? "missing";
    if (state === "unsatisfied") detailParts.push(gate === "reviewed" ? "rejected" : gate === "verified" ? "failed" : "unsatisfied");
    else if (state === "stale") {
      const reason = STALE_REASON[asString(first.staleReason) ?? ""];
      detailParts.push(reason ? `stale: ${reason}` : "stale");
    } else if (state === "applicability-pending") {
      const prior = asString(first.priorVerdict);
      detailParts.push(prior ? `pending: ${prior}` : "pending");
    }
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
  row: Record<string, unknown>,
  gates: readonly KanshiGateData[],
  akumas: readonly { label: string; life?: string }[],
  dispatchIncomplete: boolean,
  akumasUnavailable: boolean,
): string {
  const delivered = row.delivered === true;
  const hasBlocker = Array.isArray(row.prerequisites) && row.prerequisites.some((entry) => asString(asRecord(entry)?.state) !== "unknown");
  if (!delivered) {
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

function sectionMeta(section: Record<string, unknown> | undefined): {
  status: "ok" | "absent" | "unavailable";
  diagnostic?: string;
  warnings: string[];
} {
  if (!section) return { status: "absent", warnings: [] };
  const warnings = asStrings(section.warnings);
  if (section.kind === "absent") return { status: "absent", warnings };
  if (section.kind === "failed") {
    const coordinate = asString(section.coordinate);
    const diag = asString(section.diagnostic) ?? "unavailable";
    return { status: "unavailable", diagnostic: coordinate ? `${coordinate} · ${diag}` : diag, warnings };
  }
  return { status: "ok", warnings };
}

function projectContractRow(
  row: Record<string, unknown>,
  observedAt: string,
  dispatchIncomplete: boolean,
  akumasUnavailable: boolean,
  akumaLifeById: ReadonlyMap<string, string>,
): KanshiContractRowData {
  const id = asString(row.id) ?? "kei/unknown";
  const title = asString(row.title) ?? "title unavailable";
  const delivered = row.delivered === true;
  const activityAge = formatAgo(asString(row.lastActivityAt), observedAt);
  const deliverAge = delivered ? formatAgo(asString(row.deliveredAt), observedAt) : undefined;
  const deliverGate: KanshiGateData = {
    box: delivered ? "x" : " ",
    label: "deliver",
    ...(deliverAge && deliverAge !== activityAge ? { detail: deliverAge } : {}),
  };
  const extraGates = Array.isArray(row.gates)
    ? row.gates.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined).map(projectGate)
    : [];
  const gates = [deliverGate, ...extraGates];

  const diffRec = asRecord(row.diffStat);
  const insertions = asNumber(diffRec?.insertions);
  const deletions = asNumber(diffRec?.deletions);
  const diffStat = insertions !== undefined && deletions !== undefined ? { insertions, deletions } : undefined;

  const akumas: { label: string; life?: string }[] = [];
  if (Array.isArray(row.akumas)) {
    for (const rawLink of row.akumas) {
      const link = asRecord(rawLink);
      const linkId = asString(link?.id);
      if (!linkId) continue;
      const life = asString(link?.life) ?? akumaLifeById.get(linkId);
      if (!akumasUnavailable && (life === "asleep" || life === "killed" || life === "stillborn")) continue;
      const names = asStrings(link?.aliases);
      for (const label of names.length > 0 ? names : [linkId]) {
        akumas.push({ label, ...(life && life !== "running" ? { life } : {}) });
      }
    }
  }

  const needs: string[] = [];
  if (Array.isArray(row.prerequisites)) {
    for (const rawNeed of row.prerequisites) {
      const need = asRecord(rawNeed);
      const contractId = asString(need?.contractId);
      const state = asString(need?.state);
      if (!contractId) continue;
      const short = contractId.startsWith("kei/") ? contractId.slice(4) : contractId;
      needs.push(state && state !== "active" ? `${short} (${state})` : short);
    }
  }

  return {
    id,
    title,
    mark: contractMarkFor(row, extraGates, akumas, dispatchIncomplete, akumasUnavailable),
    delivered,
    ...(diffStat ? { diffStat } : {}),
    ...(activityAge ? { activityAge } : {}),
    gates,
    akumas,
    needs,
  };
}

function projectAkumaRow(
  row: Record<string, unknown>,
  observedAt: string,
  mirrorAgentId?: string,
): KanshiAkumaRowData {
  const id = asString(row.id) ?? "aku/unknown";
  const aliases = asStrings(row.aliases);
  const primary = aliases[0] ?? id;
  const otherAliases = aliases.slice(1).filter((name) => name !== primary);
  const life = asString(row.life) ?? "running";
  const work = asRecord(row.work);
  const turnRec = work?.kind === "open" ? asRecord(work.turn) : undefined;
  const turnSeq = asNumber(turnRec?.sequence);
  const open = work?.kind === "open" && turnSeq !== undefined;
  const workPending = Array.isArray(work?.pending) ? work.pending.length : undefined;
  const pendingCount = workPending ?? asNumber(row.pending) ?? 0;

  const facts: string[] = [];
  if (open) {
    facts.push(`turn/${turnSeq}`);
    const timing = asRecord(work?.turnTiming);
    const elapsed = formatAge(asString(timing?.startedAt), observedAt);
    if (elapsed !== undefined) facts.push(elapsed === "0s" ? "just started" : elapsed);
    if (timing?.lastActivityAt === null) {
      facts.push("no activity yet");
    } else {
      const act = formatAgo(asString(timing?.lastActivityAt), observedAt);
      if (act !== undefined) facts.push(`active ${act}`);
    }
  } else {
    facts.push(life);
    if (life !== "running") {
      const lifeAge = formatAgo(asString(row.lifeAt), observedAt);
      const actAge = formatAgo(asString(row.lastActivityAt), observedAt);
      if (lifeAge) facts.push(lifeAge);
      if (actAge && actAge !== lifeAge) facts.push(`active ${actAge}`);
    }
    const outcome = work?.kind === "idle" ? asRecord(work.outcome) : undefined;
    const verdict = asString(outcome?.verdict);
    const historyId = asString(outcome?.historyId);
    if (verdict && historyId) facts.push(`${verdict} ${historyId}`);
  }

  let preview: string | undefined;
  let previewIsCommand: boolean | undefined;
  let awaitingApproval: string[] | undefined;
  if (open) {
    const awaiting = asRecord(work?.awaiting);
    if (awaiting) {
      const reqs = Array.isArray(awaiting.requests) ? awaiting.requests : [];
      awaitingApproval = reqs
        .map((req) => {
          const r = asRecord(req);
          const tool = asString(r?.tool) ?? asString(r?.kind) ?? "approval";
          const summary = asString(r?.summary);
          return summary ? `${tool}: ${summary}` : tool;
        })
        .slice(0, 3);
      if (awaitingApproval.length === 0) awaitingApproval = ["approval requested"];
    } else {
      const rawText = asString(asRecord(work?.summary)?.text);
      if (rawText) {
        if (rawText.startsWith("run $ ")) {
          preview = rawText.slice(4);
          previewIsCommand = true;
        } else {
          preview = rawText;
          previewIsCommand = rawText.startsWith("$ ");
        }
      }
    }
  }

  const warnings = asStrings(row.warnings);
  if (work?.kind === "unavailable") {
    warnings.push(`work unavailable · ${asString(work.diagnostic) ?? "failed"}`);
  }

  const parent = asString(row.parentAlias) ?? asString(row.parentAkumaId);
  const contract = asString(row.contract);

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

function projectDebtRow(row: Record<string, unknown>): KanshiDebtRowData {
  const id = asString(row.id) ?? "debt/unknown";
  const priority = asNumber(row.priority) ?? 2;
  const title = asString(row.title) ?? id;
  const disposition = row.disposition === "blocked" ? "blocked" : "ready";
  const contractRec = asRecord(row.contract);
  const contract = contractRec?.kind === "associated"
    ? asString(contractRec.contractId)
    : contractRec?.kind === "unavailable"
      ? "contract association unavailable"
      : undefined;
  return {
    id,
    priority,
    title,
    disposition,
    mark: disposition === "blocked" ? "‖" : "○",
    ...(contract ? { contract } : {}),
  };
}

async function resolveCwd(cwd: string): Promise<string | null> {
  try {
    return await realpath(cwd);
  } catch (error) {
    const code = asRecord(error)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function resolveScope(sdk: KeiyakuSdk, realCwd: string | null): Promise<{ world: string | null; repo: unknown | undefined } | null> {
  if (!realCwd || !sdk.Kanshi || !sdk.World || !sdk.Repo) return null;
  let repo: { readonly root: string; readonly cwd: string } | undefined;
  try {
    repo = await sdk.Repo.at(realCwd);
  } catch (error) {
    if (asRecord(error)?.code !== "no-git-world") throw error;
  }
  const located = await sdk.World.locate(repo ? { cwd: realCwd, repositoryRoot: repo.root } : realCwd);
  const world = located !== null && await sdk.World.established(located) ? located : null;
  if (world === null && repo === undefined) return null;
  return { world, repo };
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
  function count(field: typeof unavailable[number], value: unknown) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
    unavailable.push(field);
    const rec = asRecord(value);
    if (rec?.kind !== "absent") {
      issues.push(`${field}: ${asString(asRecord(rec?.failure)?.message) ?? asString(rec?.diagnostic) ?? "unavailable"}`);
    }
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
  const reportObservedAt = asString(report.observedAt) ?? observedAt;
  const akumaSection = asRecord(report.akumas);
  const akumaMeta = sectionMeta(akumaSection);
  const akumaRowsRaw = akumaMeta.status === "ok" && Array.isArray(akumaSection?.rows)
    ? akumaSection.rows.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined)
    : [];
  const akumaRows: KanshiAkumaRowData[] = [];
  const { world } = scope;
  // Navigation is optional. Bound the whole enrichment, including callers
  // whose client cannot cancel an exact-ID refresh.
  const signal = AbortSignal.timeout(1500);
  async function project(row: Record<string, unknown>) {
    const id = asString(row.id);
    let mirrorId: string | undefined;
    if (id && world && peekMirror && visible && !signal.aborted) {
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

  const contractSection = asRecord(report.contracts);
  const contractMeta = sectionMeta(contractSection);
  const dispatchPartial = asNumber(contractSection?.dispatchPartial);
  const dispatchIncomplete = dispatchPartial !== undefined || contractSection?.dispatchUnavailable === true;
  const contractRowsRaw = contractMeta.status === "ok" && Array.isArray(contractSection?.rows)
    ? contractSection.rows.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined)
    : [];
  const contractRows = contractRowsRaw.map((row) =>
    projectContractRow(row, reportObservedAt, dispatchIncomplete, akumaMeta.status !== "ok", akumaLifeById),
  );

  const debtSection = asRecord(report.debts);
  const debtMeta = sectionMeta(debtSection);
  const debtRowsRaw = debtMeta.status === "ok" && Array.isArray(debtSection?.rows)
    ? debtSection.rows.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined)
    : [];
  const debtRows = debtRowsRaw.map(projectDebtRow);

  const countsRec = asRecord(contractSection?.counts);
  const contractsTotal = (asNumber(countsRec?.delivered) ?? 0) + (asNumber(countsRec?.undelivered) ?? 0) || contractRows.length;

  return {
    present: true,
    observedAt: reportObservedAt,
    contracts: {
      ...contractMeta,
      total: contractsTotal,
      ...(asNumber(contractSection?.skipped) !== undefined ? { skipped: asNumber(contractSection?.skipped) } : {}),
      ...(dispatchPartial !== undefined ? { dispatchPartial } : {}),
      rows: contractRows,
    },
    akumas: {
      ...akumaMeta,
      ...(asNumber(akumaSection?.total) !== undefined ? { total: asNumber(akumaSection?.total) } : {}),
      ...(asNumber(akumaSection?.skipped) !== undefined ? { skipped: asNumber(akumaSection?.skipped) } : {}),
      ...(akumaSection?.more === true ? { more: true } : {}),
      rows: akumaRows,
    },
    debts: {
      ...debtMeta,
      ...(asNumber(debtSection?.total) !== undefined ? { total: asNumber(debtSection?.total) } : {}),
      ...(asNumber(debtSection?.skipped) !== undefined ? { skipped: asNumber(debtSection?.skipped) } : {}),
      ...(debtSection?.more === true ? { more: true } : {}),
      rows: debtRows,
    },
  };
}
