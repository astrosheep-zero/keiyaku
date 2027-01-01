import { isKeiyakuError } from "../errors.js";
import { z } from "zod";
import { boundedDiagnostic as diagnostic } from "../settings.js";
import type { WorldRoot } from "../world.js";
import {
  createLiveStatusReader,
  waitComplete,
  type WaitStatusObservation,
  type WaitReason,
  type OutcomeObserver,
} from "./akuma-observe.js";
import { pathsForAkumaId, reportHistoryIdSchema, type AkumaId } from "./identity.js";
import { localClosure } from "./heart/facts.js";
import type { WaitFacts, WaitReportFrontier } from "./heart/index.js";
import { UnsupportedHeartSchemaError } from "./heart/storage.js";
import type { AkumaStatus } from "./akuma.js";
import type { AkumaWaitItem } from "./selection-observation.js";
import { projectFact, projectSettledTurn } from "./projection.js";
import { projectSignalWindow } from "./status-projection.js";
import { createDirectoryWake, heartWatchFiles } from "./watch-poll.js";

export type NativeWaitResult = Readonly<{ reason: WaitReason; results: readonly AkumaWaitItem[] }>;

export const waitReportSchema = z
  .strictObject({ report: reportHistoryIdSchema, text: z.string() })
  .readonly()
  .meta({ id: "WaitReport" });
type WaitReport = Readonly<{ id: AkumaId; preview: z.output<typeof waitReportSchema> }>;

const REPORT_GRAPHEME_LIMIT = 4_000;
const reportGraphemes = new Intl.Segmenter("und", { granularity: "grapheme" });

function boundedReportText(text: string): string {
  let count = 0;
  let end = 0;
  for (const { index } of reportGraphemes.segment(text)) {
    if (++count === REPORT_GRAPHEME_LIMIT) end = index;
    if (count > REPORT_GRAPHEME_LIMIT) return `${text.slice(0, end)}\u2026`;
  }
  return text;
}

export function isWaitAbort(error: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  if (error === signal.reason) return true;
  if (error instanceof AggregateError)
    return error.errors.length > 0 && error.errors.every((reason) => isWaitAbort(reason, signal));
  return error instanceof Error && error.cause !== undefined && isWaitAbort(error.cause, signal);
}

export function startWaitClock(timeoutMs: number | undefined, caller?: AbortSignal, startedAt = performance.now()) {
  const deadline = timeoutMs === undefined ? Infinity : startedAt + timeoutMs;
  const stop = new AbortController();
  const signal = caller === undefined ? stop.signal : AbortSignal.any([caller, stop.signal]);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let exhausted = false;
  const remaining = () => deadline - performance.now();
  function expire(): void {
    if (signal.aborted) return;
    exhausted = true;
    stop.abort();
  }
  function schedule(): void {
    const left = remaining();
    if (left <= 0) expire();
    else timeout = setTimeout(schedule, Math.min(left, 2_147_483_647));
  }
  function expired(): boolean {
    if (timeoutMs !== undefined && timeoutMs > 0 && remaining() <= 0) expire();
    return exhausted;
  }
  function beforeRead(): void {
    expired();
    signal.throwIfAborted();
  }
  function close(): void {
    clearTimeout(timeout);
    signal.removeEventListener("abort", close);
  }
  // A requested zero still grants the one initial observation.
  if (timeoutMs !== undefined && timeoutMs > 0 && !signal.aborted) {
    signal.addEventListener("abort", close, { once: true });
    schedule();
  }
  return {
    signal,
    stop,
    remaining,
    beforeRead,
    startedAt,
    expired,
    close,
  };
}

function waitDetail({ activity, activityDiagnostic }: WaitStatusObservation, activitySince?: number) {
  if (activityDiagnostic !== undefined) return { events: { reason: diagnostic(activityDiagnostic) } };
  return projectSignalWindow(
    (activity ?? []).map(projectFact),
    activitySince === undefined ? {} : { afterSequence: activitySince },
  );
}

function completionItem(snapshot: WaitStatusObservation, includeTail: boolean, activitySince?: number): AkumaWaitItem {
  const { id: akuma, life, outcome, lastActivityAt, openTurn, turnTiming } = snapshot;
  const subject = {
    akuma,
    ...(lastActivityAt === null ? {} : { lastActivityAt }),
    ...(snapshot.hasPendingTell ? { pending: true as const } : {}),
  };
  const last = outcome === undefined ? undefined : projectSettledTurn(outcome);
  const history = last === undefined ? {} : { last };
  if (life === "running")
    return {
      ...subject,
      ...history,
      state: "running",
      ...(openTurn === undefined ? {} : { turn: `turn/${openTurn}` as const }),
      ...(turnTiming === undefined ? {} : { turnTiming }),
      ...(includeTail ? waitDetail(snapshot, activitySince) : {}),
    };
  if (!waitComplete(life, snapshot.hasPendingTell)) return { ...subject, ...history, state: "waiting" };
  if (life === "asleep") return last === undefined ? { ...subject, state: "idle" } : { ...subject, ...last };
  const closure = life === "killed" ? localClosure(snapshot.latestBody) : undefined;
  return {
    ...subject,
    ...history,
    state: life === "killed" && !closure ? "canceled" : "failed",
    life,
    reason: snapshot.latestBody?.hung?.diagnostic ?? closure ?? life,
  };
}

type RetainedWaitEvidence = { outcome?: NonNullable<WaitFacts["outcome"]>; lastActivityAt?: string };

function unavailableWaitMember(
  akuma: AkumaId,
  { outcome, lastActivityAt }: RetainedWaitEvidence,
  error: unknown,
  stopped: boolean,
): AkumaWaitItem | undefined {
  if (outcome === undefined && lastActivityAt === undefined) {
    if (stopped) return undefined;
    if (isKeiyakuError(error, "akuma-not-born")) return { state: "missing", akuma };
  }
  return {
    state: "unavailable",
    akuma,
    ...(outcome === undefined ? {} : { last: projectSettledTurn(outcome) }),
    ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
    ...(stopped ? {} : { reason: diagnostic(error) }),
  };
}

async function notifyWaitOutcomes(items: Iterable<AkumaWaitItem>, observer?: OutcomeObserver): Promise<void> {
  await Promise.all(
    Array.from(items, async (item) => {
      const terminal =
        "last" in item ? item.last?.turn : item.state !== "running" && "turn" in item ? item.turn : undefined;
      if (terminal !== undefined) await observer?.(item.akuma, [terminal]);
    }),
  );
}

/** One compact native observer supplies every set-wait caller; only invocation tracks reports. */
export function createAkumaWaitObserver(
  path: WorldRoot,
  selected: readonly AkumaId[],
  timeoutMs: number | undefined,
  includeInvocationDetail = false,
) {
  const ids = [...new Set(selected)];
  const readers = new Map<AkumaId, ReturnType<typeof createLiveStatusReader>>();
  const items = new Map<AkumaId, AkumaWaitItem>();
  const unavailable = new Map<AkumaId, unknown>();
  const watermarks = includeInvocationDetail ? new Map<AkumaId, number>() : undefined;
  const trackDelta = includeInvocationDetail && timeoutMs !== 0;
  const activitySince = trackDelta ? new Map<AkumaId, number>() : undefined;
  const includeTiming = (timeoutMs ?? 0) > 0;
  let report: WaitReport | undefined;
  const reportAfter = (id: AkumaId) =>
    watermarks === undefined || report !== undefined ? undefined : (watermarks.get(id) ?? null);
  const observeReport = (id: AkumaId, frontier: WaitReportFrontier): void => {
    if (watermarks === undefined || frontier === undefined) return;
    if (!watermarks.has(id)) watermarks.set(id, frontier.sequence);
    if (frontier.report !== undefined) {
      const { sequence, text } = frontier.report;
      report = { id, preview: { report: `report/${sequence}`, text: boundedReportText(text) } };
    }
  };
  const satisfied = (id: AkumaId) =>
    ![undefined, "missing", "unavailable", "running", "waiting"].includes(items.get(id)?.state);
  const observe = async (signal?: AbortSignal, beforeRead = () => signal?.throwIfAborted()): Promise<void> => {
    for (const id of ids) {
      beforeRead();
      const witnessed: RetainedWaitEvidence = {};
      try {
        const reader = readers.get(id) ?? createLiveStatusReader(pathsForAkumaId(path, id), id);
        readers.set(id, reader);
        const snapshot = await reader.wait(
          { includeTail: includeInvocationDetail, includeTiming, reportAfter: reportAfter(id) },
          signal,
          beforeRead,
          ({ outcome, lastActivityAt, reportFrontier, timelineFrontier }) => {
            if (activitySince !== undefined && !activitySince.has(id)) activitySince.set(id, timelineFrontier);
            if (outcome !== undefined) witnessed.outcome = outcome;
            if (lastActivityAt !== null) witnessed.lastActivityAt = lastActivityAt;
            observeReport(id, reportFrontier);
          },
        );
        items.set(id, completionItem(snapshot, includeInvocationDetail, activitySince?.get(id)));
        unavailable.delete(id);
      } catch (error) {
        if (error instanceof UnsupportedHeartSchemaError) throw error;
        const stopped = signal !== undefined && isWaitAbort(error, signal);
        const member = unavailableWaitMember(id, witnessed, error, stopped);
        if (member !== undefined) items.set(id, member);
        if (stopped) throw error;
        if (member?.state === "unavailable") unavailable.set(id, error);
        else unavailable.delete(id);
      }
    }
  };
  return {
    items,
    resultItem(id: AkumaId, expired: boolean): AkumaWaitItem {
      const item = items.get(id) ?? { state: "unavailable", akuma: id };
      if (item.state !== "running" || expired || item.turnTiming === undefined) return item;
      const { turnTiming: _timing, ...observed } = item;
      return observed;
    },
    satisfied,
    reported: () => report,
    unavailableCauses: () => unavailable.values(),
    observe,
    notify: (observer?: OutcomeObserver) => notifyWaitOutcomes(items.values(), observer),
    clear(): void {
      for (const reader of readers.values()) reader.clear();
    },
  };
}

export async function executeWaitAkuma(
  input: Readonly<{
    path: WorldRoot;
    ids: readonly AkumaStatus["id"][];
    completion: "any" | "all";
    timeoutMs?: number;
    signal?: AbortSignal;
    outcomeObserved?: OutcomeObserver;
  }>,
): Promise<NativeWaitResult> {
  const ids = [...new Set(input.ids)];
  const observer = createAkumaWaitObserver(input.path, ids, input.timeoutMs);
  const clock = startWaitClock(input.timeoutMs, input.signal);
  const files = input.timeoutMs === 0
    ? []
    : ids.flatMap((id) => heartWatchFiles(pathsForAkumaId(input.path, id).heart));
  const wake = createDirectoryWake(files, clock.signal);
  const complete = () =>
    ids.length > 0 && (input.completion === "any" ? ids.some(observer.satisfied) : ids.every(observer.satisfied));
  try {
    try {
      do {
        await observer.observe(clock.signal, clock.beforeRead);
        if (
          complete() ||
          [...observer.items.values()].some((item) => item.state === "missing") ||
          input.timeoutMs === 0 ||
          clock.expired()
        )
          break;
        await wake.wait(500, clock.remaining());
      } while (true);
    } catch (error) {
      if (!clock.expired() || !isWaitAbort(error, clock.stop.signal)) throw error;
    }
    input.signal?.throwIfAborted();
  } finally {
    wake.close();
    clock.close();
    observer.clear();
  }
  const completed = complete();
  const expired =
    !completed && ![...observer.items.values()].some((item) => item.state === "missing") && clock.expired();
  await observer.notify(input.outcomeObserved);
  return {
    reason: completed ? "completed" : "deadline",
    results: ids.map((akuma) => observer.resultItem(akuma, expired)),
  };
}
