import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { CountsEvent, KanshiBoardData, KanshiCountsData } from "../shared/kanshi-rpc.js";
import { projectKanshiBoardData } from "./kanshi-board.js";
import { loadInstalledKeiyakuSdk, type KanshiCountsReport } from "./sdk.js";
import { raceAbort } from "./transport.js";

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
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

async function scopedKanshi(realCwd: string | null) {
  if (realCwd === null) return null;
  const { Kanshi, World, Repo } = await loadInstalledKeiyakuSdk();
  if (typeof Kanshi?.of !== "function" || typeof World?.locate !== "function" ||
      typeof World.established !== "function" || typeof Repo?.at !== "function") {
    throw new Error("Installed Keiyaku SDK does not expose the Kanshi workspace observation surface");
  }
  const repo = await Repo.at(realCwd).catch((error: unknown) => {
    if (errorCode(error) !== "no-git-world") throw error;
    return undefined;
  });
  const located = await World.locate(repo ? { cwd: realCwd, repositoryRoot: repo.root } : realCwd);
  const world = located !== null && await World.established(located) ? located : null;
  return world === null && repo === undefined ? null : { world, kanshi: Kanshi.of({ world, ...(repo ? { repo } : {}) }) };
}

const absentCounts = (): KanshiCountsData => ({ present: false, contracts: 0, runningAkumas: 0, debts: 0 });

export async function readKanshiCounts(cwd: string): Promise<KanshiCountsData> {
  const realCwd = await resolveCwd(cwd);
  return realCwd === null ? absentCounts() : readResolvedCounts(realCwd);
}

async function readResolvedCounts(realCwd: string): Promise<KanshiCountsData> {
  const scope = await scopedKanshi(realCwd);
  if (!scope) return absentCounts();
  const counts = await scope.kanshi.counts();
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
  const scope = await scopedKanshi(await resolveCwd(cwd));
  if (!scope) {
    return {
      present: false,
      observedAt,
      contracts: { ...emptySection, total: 0 },
      akumas: emptySection,
      debts: emptySection,
    };
  }
  const report = await scope.kanshi.board();
  const { world } = scope;
  if (!world || !peekMirror || !visible || "kind" in report.akumas) return projectKanshiBoardData(report);

  // Navigation is optional. Bound the whole enrichment, including callers
  // whose client cannot cancel an exact-ID refresh.
  const signal = AbortSignal.timeout(1500);
  const mirrorIds = new Map<string, string>();
  const rows = report.akumas.rows ?? [];
  const lookup = async (id: string) => {
    const mirrorId = await raceAbort(signal, async () => {
      const agentId = await peekMirror(world, id);
      signal.throwIfAborted();
      return agentId && await visible(agentId, world, id) ? agentId : undefined;
    }).catch(() => undefined);
    if (mirrorId !== undefined) mirrorIds.set(id, mirrorId);
  };
  for (let i = 0; i < rows.length && !signal.aborted; i += 4) {
    await Promise.all(rows.slice(i, i + 4).map(({ id }) => lookup(id)));
  }
  return projectKanshiBoardData(report, mirrorIds);
}