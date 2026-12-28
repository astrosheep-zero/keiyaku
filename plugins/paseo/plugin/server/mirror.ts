import { z } from "zod";
import type { ProviderEvent, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type { History, Row } from "./keiyaku.js";
import type { AdmittedMessage } from "./message.js";

type Emit = (event: ProviderEvent) => void;
type Turn = { sequence: number; closed: boolean };

function ended(history: History, sequence: number): boolean {
  return history.rows.some((row) => row.kind === "outcome" && row.turnSequence === sequence) ||
    history.lostTurns?.some((lost) => lost.turnSequence === sequence) === true;
}

export function createMirror(sessionId: string, emit: Emit) {
  let covered: { high: number; signatures: Map<number, string> } | undefined;
  let turn: Turn | undefined;
  const openTurns = new Map<number, Turn>();
  let unhealthy = false;
  let coverageNotice = "";
  let submissions = 0;
  let deferred: History | undefined;
  let deferredReannounce = false;
  let deferredActiveTurnSequence: number | undefined;
  const displayedTells = new Map<string, number | undefined>();
  // Scope Paseo's transient turnId to this provider session so a reopened mirror
  // never collides with a prior connection's turn_failed/turn_canceled closedTurnId.
  const turnId = (sequence: number) => `${sessionId}:turn/${sequence}`;
  const item = (value: ProviderTimelineItem, timestamp?: string) => emit({
    type: "timeline.item", sessionId, item: value, ...(timestamp === undefined ? {} : { timestamp }),
  });
  const observationWarning = (row: Extract<Row, { kind: "adapter-diagnostic" }>) => {
    item({ type: "notification", id: `keiyaku:observation/${row.sequence}`, level: "warning",
      message: `Observation incomplete: unsupported or malformed ${row.recordKind} record at sequence ${row.sequence}.` }, row.at);
  };
  const finish = (target: Turn | undefined, state: "completed" | "failed" | "canceled", message?: string) => {
    if (!target || target.closed) return;
    target.closed = true;
    openTurns.delete(target.sequence);
    emit({ type: "session.turn", sessionId, turnId: turnId(target.sequence), state,
      ...(message === undefined ? {} : { error: { message } }) });
  };
  const failLost = (history: History) => {
    for (const { turnSequence, reason } of history.lostTurns ?? []) {
      const target = openTurns.get(turnSequence);
      if (!target || history.rows.some((row) => row.kind === "outcome" && row.turnSequence === turnSequence)) continue;
      const message = `Keiyaku lost local execution of turn/${turnSequence} (${reason}); no outcome was recorded.`;
      item({ type: "error", id: `keiyaku:lost/${turnSequence}`, message });
      finish(target, "failed", message);
    }
  };
  const userMessage = (row: AdmittedMessage, clientMessageId?: string) => {
    if (displayedTells.has(row.tellId)) {
      if (row.sequence !== undefined) displayedTells.set(row.tellId, row.sequence);
      return;
    }
    displayedTells.set(row.tellId, row.sequence);
    item({ type: "user_message", id: `keiyaku:tell/${row.tellId}`, text: row.text,
      ...(clientMessageId === undefined ? {} : { clientMessageId }) }, row.at);
  };
  const mirror = {
    seed(history: History, activeTurnSequence?: number) {
      const { rows } = history;
      covered = { high: history.highest ?? 0,
        signatures: new Map(rows.map((row) => [row.sequence, JSON.stringify(row)])) };
      for (const row of rows) {
        if (row.kind === "tell") displayedTells.set(row.tellId, row.sequence);
        else if (row.kind === "adapter-diagnostic") observationWarning(row);
      }
      const latest = rows.filter((row) => row.kind === "turn").sort((a, b) => a.sequence - b.sequence).at(-1);
      const fallbackActive = activeTurnSequence !== undefined && !ended(history, activeTurnSequence)
        ? activeTurnSequence : undefined;
      const sequence = latest?.kind === "turn"
        ? (fallbackActive !== undefined && fallbackActive > latest.sequence ? fallbackActive : latest.sequence)
        : fallbackActive;
      if (sequence !== undefined) {
        turn = { sequence, closed: ended(history, sequence) };
        if (!turn.closed) {
          openTurns.set(turn.sequence, turn);
          emit({ type: "session.turn", sessionId, turnId: turnId(turn.sequence), state: "started" });
        }
      }
    },
    hold() {
      submissions++;
      return (publish = true) => {
        submissions--;
        if (submissions === 0) {
          const rows = deferred;
          const reannounce = deferredReannounce;
          const active = deferredActiveTurnSequence;
          deferred = undefined;
          deferredReannounce = false;
          deferredActiveTurnSequence = undefined;
          if (rows && publish) mirror.publish(rows, reannounce, active);
        }
      };
    },
    currentTurnId: () => turn && !turn.closed ? turnId(turn.sequence) : undefined,
    refreshedTurnId(tellId: string) {
      const rows = deferred?.rows;
      const tell = rows?.find((row) => row.kind === "tell" && row.tellId === tellId);
      const delivered = tell?.kind === "tell" ? tell.deliveries.at(-1)?.turnSequence : undefined;
      if (delivered === undefined || !rows?.some((row) => row.kind === "turn" && row.sequence === delivered)) return undefined;
      if (deferred && ended(deferred, delivered)) return undefined;
      if (turn?.sequence === delivered && turn.closed) return undefined;
      return turnId(delivered);
    },
    admit(row: AdmittedMessage, clientMessageId: string) {
      userMessage(row, clientMessageId);
    },
    cancel(reason: string) {
      for (const target of openTurns.values()) finish(target, "canceled", reason);
    },
    observedTurn(): Readonly<{ cancel(reason: string): void }> | undefined {
      if (!turn || turn.closed) return undefined;
      const observed = turn;
      return { cancel(reason: string) {
        if (deferred && ended(deferred, observed.sequence)) return;
        finish(observed, "canceled", reason);
      } };
    },
    unreadable() {
      deferredReannounce = false;
      deferredActiveTurnSequence = undefined;
      if (!unhealthy) item({ type: "notification", level: "warning",
        id: `keiyaku:unreadable/${covered ? Math.min(...covered.signatures.keys()) : 0}`,
        message: "Keiyaku read surface unavailable; retaining the previous mirror." });
      unhealthy = true;
    },
    publish(input: History, reannounce = false, activeTurnSequence?: number) {
      // Hold racing reads until native Tell identity can replace the optimistic item.
      if (submissions > 0) {
        deferred = input;
        deferredReannounce ||= reannounce;
        if (activeTurnSequence !== undefined) deferredActiveTurnSequence = activeTurnSequence;
        return;
      }
      const rows = [...input.rows].sort((a, b) => a.sequence - b.sequence);
      // A long-running Turn's start row can scroll past the bounded recent window;
      // open it from the authoritative running status before emitting its rows.
      if (
        activeTurnSequence !== undefined &&
        (!turn || activeTurnSequence > turn.sequence) &&
        !ended(input, activeTurnSequence) &&
        !rows.some((row) => row.kind === "turn" && row.sequence >= activeTurnSequence)
      ) {
        failLost(input);
        turn = { sequence: activeTurnSequence, closed: false };
        openTurns.set(turn.sequence, turn);
        emit({ type: "session.turn", sessionId, turnId: turnId(turn.sequence), state: "started" });
      }
      const lowest = rows[0]?.sequence;
      // Public history metadata, not projected sequence holes, owns coverage.
      // Neither missing retention nor a bounded read is an execution outcome.
      const uncoveredEarlier = input.hasEarlier && (!covered || lowest === undefined || lowest > covered.high);
      const notice = input.historyLost ? "retention" : uncoveredEarlier ? "bounded" : "";
      const noticeKey = notice ? `${notice}/${input.lowestRetained ?? "empty"}` : "";
      if (noticeKey && noticeKey !== coverageNotice) {
        item({ type: "notification", level: "warning", id: `keiyaku:window/${lowest ?? "empty"}`,
          message: input.historyLost
            ? "Keiyaku reports history outside retention; retained records remain available. Execution state is unchanged."
            : "Earlier retained history is outside this bounded mirror read. Execution state is unchanged." });
      }
      coverageNotice = noticeKey;
      for (const row of rows) {
        if (covered?.signatures.get(row.sequence) === JSON.stringify(row)) continue;
        if (row.kind === "tell") {
          userMessage(row);
        } else if (row.kind === "call") {
          item({ type: "user_message", id: `keiyaku:call/${row.sequence}`, text: row.text }, row.at);
        } else if (row.kind === "turn") {
          // Publish retained starts even when their outcomes arrive in this read.
          // Older starts must not reopen a sealed or superseded Turn.
          if (!turn || row.sequence > turn.sequence) {
            failLost(input);
            turn = { sequence: row.sequence, closed: false };
            openTurns.set(turn.sequence, turn);
            emit({ type: "session.turn", sessionId, turnId: turnId(turn.sequence), state: "started" });
          }
        } else if (row.kind === "tool") {
          const toolIdentity = `${row.turnSequence}/${row.toolId}`;
          const result = row.result;
          // The result's own output is the observed text; its diagnostic message is
          // only the stand-in an older producer wrote instead, so an honestly empty
          // output is never replaced by its diagnostic.
          const output = result === undefined ? undefined : result.output === undefined ? result.message : result.output;
          const single = row.call.kind === "fileChange" && row.call.changes.length === 1 ? row.call.changes[0] : undefined;
          const detail: Extract<ProviderTimelineItem, { type: "tool_call" }>["detail"] = row.call.kind === "run"
            ? { type: "shell", command: row.call.command,
              ...(output === undefined ? {} : { output }),
              ...(result?.exitCode === undefined ? {} : { exitCode: result.exitCode }) }
            : row.call.kind === "read"
              ? { type: "read", filePath: row.call.path,
                ...(row.call.offset === undefined ? {} : { offset: row.call.offset }),
                ...(row.call.limit === undefined ? {} : { limit: row.call.limit }),
                ...(output === undefined ? {} : { content: output }) }
              : row.call.kind === "search"
                ? { type: "search", query: row.call.query,
                  ...(output === undefined ? {} : { content: output }),
                  ...(row.truncated === undefined ? {} : { truncated: row.truncated }) }
                // One observed file patch is the whole operation; anything else keeps
                // the complete change list so no single file stands in for the rest.
                : row.call.kind === "fileChange" && single?.patch !== undefined
                  ? { type: "edit", filePath: single.path, unifiedDiff: single.patch }
                  : { type: "unknown", input: z.json().parse(row.call), output: result === undefined ? null : z.json().parse(result) };
          item({ type: "tool_call", id: `keiyaku:tool/${toolIdentity}`, callId: `tool/${toolIdentity}`, name: row.name,
            detail, metadata: { turnSequence: row.turnSequence, sequence: row.sequence,
              ...(row.truncated === undefined ? {} : { truncated: row.truncated }),
              call: z.json().parse(row.call), phase: row.phase,
              ...(result === undefined ? {} : { result: z.json().parse(result) }) },
            ...(result?.status === "error"
              ? { status: "failed", error: z.json().parse(result) }
              : { status: row.phase === "started" ? "running" : "completed", error: null }) }, row.at);
        } else if (row.kind === "said") {
          item({ type: "assistant_message", id: `keiyaku:said/${row.sequence}`, text: row.text }, row.at);
        } else if (row.kind === "thought") {
          item({ type: "reasoning", id: `keiyaku:thought/${row.sequence}`, text: row.text }, row.at);
        } else if (row.kind === "adapter-diagnostic") {
          observationWarning(row);
        } else if (row.kind === "surveillance") {
          const action = row.off ? "Unsurveilled" : "Surveilled";
          item({ type: "notification", id: `keiyaku:surveillance/${row.sequence}`, level: "info",
            message: row.owner ? `${action}: ${row.owner}` : action }, row.at);
        } else if (row.kind === "report") {
          item({ type: "notification", id: `keiyaku:report/${row.sequence}`, level: "info",
            message: `Progress report: ${row.text}` }, row.at);
        } else if (row.kind === "note") {
          item({ type: "notification", id: `keiyaku:note/${row.sequence}`, level: "info", message: row.text }, row.at);
        } else if (row.kind === "outcome") {
          if (row.outcome.kind !== "canceled") item(row.outcome.kind === "answered"
            ? { type: "assistant_message", id: `keiyaku:turn/${row.turnSequence}`, text: row.outcome.answer }
            : { type: "error", id: `keiyaku:turn/${row.turnSequence}`, message: row.outcome.diagnostic }, row.at);
          finish(openTurns.get(row.turnSequence), row.outcome.kind === "answered" ? "completed" : row.outcome.kind,
            row.outcome.kind === "failed" ? row.outcome.diagnostic : undefined);
        }
      }
      failLost(input);
      covered = { high: Math.max(covered?.high ?? 0, input.highest ?? 0),
        signatures: new Map(rows.map((row) => [row.sequence, JSON.stringify(row)])) };
      if (lowest !== undefined) for (const [id, sequence] of displayedTells) {
        if (sequence !== undefined && sequence < lowest) displayedTells.delete(id);
      }
      unhealthy = false;
      const current = turn;
      const present = current !== undefined && (
        rows.some((row) => row.kind === "turn" && row.sequence === current.sequence) ||
        (activeTurnSequence === current.sequence && !ended(input, current.sequence))
      );
      if (reannounce && current && !current.closed && present)
        emit({ type: "session.turn", sessionId, turnId: turnId(current.sequence), state: "started" });
    },
  };
  return mirror;
}
