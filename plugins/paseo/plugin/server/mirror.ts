import { posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import type { ProviderEvent, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type { History, Row } from "./keiyaku.js";
import type { AdmittedMessage } from "./message.js";

type Emit = (event: ProviderEvent) => void;
type Turn = { sequence: number; closed: boolean };
type ToolRow = Extract<Row, { kind: "tool" }>;
type ToolDetail = Extract<ProviderTimelineItem, { type: "tool_call" }>["detail"];
type FileChanges = Extract<ToolRow["call"], { kind: "fileChange" }>["changes"];
type SaidRow = Extract<Row, { kind: "said" }>;

function fileChangeDetail(changes: FileChanges): ToolDetail | undefined {
  const [first] = changes;
  if (!first) return undefined;
  const filePath = first.path;
  if (changes.length === 1) {
    if (first.patch !== undefined) return { type: "edit", filePath, unifiedDiff: first.patch };
    const { oldText, newText, content } = first;
    if (oldText !== undefined || newText !== undefined) return { type: "edit", filePath,
      ...(oldText === undefined ? {} : { oldString: oldText }),
      ...(newText === undefined ? {} : { newString: newText }),
    };
    if (content !== undefined) return { type: "write", filePath, content };
    return { type: first.op === "add" ? "write" : "edit", filePath };
  }
  const sections: string[] = [];
  for (const { path, op, patch } of changes) {
    if (patch === undefined) return undefined;
    const body = patch.replace(/\r?\n$/u, "");
    const before = op === "add" ? "/dev/null" : `a/${path}`;
    const after = op === "delete" ? "/dev/null" : `b/${path}`;
    const header = `diff --git a/${path} b/${path}`;
    sections.push(body.startsWith("diff --git ") ? body : [header,
      ...(body.startsWith("--- ") ? [] : [`--- ${before}`, `+++ ${after}`]),
      ...(body ? [body] : []),
    ].join("\n"));
  }
  return { type: "edit", filePath, unifiedDiff: sections.join("\n\n") };
}

const searchToolNames = { content: "grep", files: "glob", web: "web_search" } as const;
const windowsAbsolute = /^(?:[a-z]:[\\/]|\\\\)/iu;

function imagePreview(row: ToolRow, cwd?: string): string | undefined {
  const { call } = row;
  if (call.kind !== "read" || row.phase !== "completed" || row.result?.status !== "ok" ||
    call.offset !== undefined || call.limit !== undefined) return undefined;
  let { path } = call;
  let uri: string | undefined;
  try {
    if (/^file:/iu.test(path)) {
      const url = new URL(path);
      path = decodeURIComponent(url.pathname);
      uri = url.href;
    } else {
      let windows = windowsAbsolute.test(path);
      if (!windows && !posix.isAbsolute(path)) {
        // Do not treat an external URI as a path under the Akuma's directory.
        if (/^[a-z][a-z\d+.-]*:/iu.test(path)) return undefined;
        if (cwd && windowsAbsolute.test(cwd)) {
          path = win32.resolve(cwd, path);
          windows = true;
        } else if (cwd && posix.isAbsolute(cwd)) path = posix.resolve(cwd, path);
      }
      if (windows || posix.isAbsolute(path)) uri = pathToFileURL(path, { windows }).href;
    }
  } catch { return undefined; }
  if (!/\.(?:png|jpe?g|gif|webp)$/iu.test(path) && !(row.name === "imageView" && /\.svg$/iu.test(path))) return undefined;
  const basename = (windowsAbsolute.test(path) ? win32 : posix).basename(path);
  const alt = (basename || "Image").replace(/[\\\[\]]/gu, "\\$&").replace(/[\r\n]/gu, " ");
  // Node escapes file-URL path bytes, but parentheses are Markdown delimiters.
  if (uri === undefined && /[\r\n]/u.test(path)) return undefined;
  const destination = uri === undefined ? `<${path.replace(/[\\<>]/gu, "\\$&")}>`
    : uri.replace(/\(/gu, "%28").replace(/\)/gu, "%29");
  return `\n\n![${alt}](${destination})\n\n`;
}

function toolDetail(row: ToolRow): ToolDetail {
  const result = row.result;
  // The result's own output is the observed text; its diagnostic message is
  // only the stand-in an older producer wrote instead, so an honestly empty
  // output is never replaced by its diagnostic.
  const output = result?.output ?? result?.message;
  const { call } = row;
  switch (call.kind) {
    case "run": return { type: "shell", command: call.command,
      ...(output === undefined ? {} : { output }),
      ...(result?.exitCode === undefined ? {} : { exitCode: result.exitCode }) };
    case "read": return { type: "read", filePath: call.path,
      ...(call.offset === undefined ? {} : { offset: call.offset }),
      ...(call.limit === undefined ? {} : { limit: call.limit }),
      ...(output === undefined ? {} : { content: output }) };
    case "search": return { type: "search", query: call.query,
      ...(call.scope === undefined ? {} : { toolName: searchToolNames[call.scope] }),
      ...(output === undefined ? {} : { content: output }),
      ...(row.truncated === undefined ? {} : { truncated: row.truncated }) };
    case "fetch": return { type: "fetch", url: call.url,
      ...(call.prompt === undefined ? {} : { prompt: call.prompt }),
      ...(output === undefined ? {} : { result: output }) };
    case "other": return { type: "unknown", input: call.input ?? null, output: output ?? null };
    case "fileChange": return fileChangeDetail(call.changes)
      ?? { type: "unknown", input: call, output: output ?? null };
  }
}

function orderedFrame(history: History, high = 0) {
  const rows = [...history.rows].sort((a, b) => a.sequence - b.sequence)
    .map((row) => ({ row, signature: JSON.stringify(row) }));
  return { rows, coverage: {
    high: Math.max(high, history.highest ?? 0),
    signatures: new Map(rows.map(({ row, signature }) => [row.sequence, signature])),
  } };
}

function ended(history: History, sequence: number): boolean {
  return history.rows.some((row) => row.kind === "outcome" && row.turnSequence === sequence) ||
    history.lostTurns?.some((lost) => lost.turnSequence === sequence) === true;
}

function rowTurn(row: Row): number {
  return row.kind === "turn" ? row.sequence : "turnSequence" in row ? row.turnSequence : 0;
}

function latestTurn(history: History, hint = 0): number {
  const latest = history.rows.reduce((sequence, row) => Math.max(sequence, rowTurn(row)), hint);
  return (history.lostTurns ?? []).reduce((sequence, lost) => Math.max(sequence, lost.turnSequence), latest);
}

type Opening = {
  rows: Map<number, Row>;
  lost: Map<number, NonNullable<History["lostTurns"]>[number]>;
  latest?: History;
  active?: number;
  registered: boolean;
  unreadable: boolean;
};

export function createMirror(sessionId: string, emit: Emit, cwd?: string) {
  let covered: ReturnType<typeof orderedFrame>["coverage"] | undefined;
  let turn: Turn | undefined;
  const openTurns = new Map<number, Turn>();
  let unhealthy = false;
  let coverageNotice = "";
  let submissions = 0;
  let opening: Opening | undefined;
  let deferred: { history: History; reannounce: boolean; active?: number | undefined } | undefined;
  const displayedTells = new Map<string, number | undefined>();
  const trailingSaid = new Map<number, Readonly<{ row: SaidRow; seeded: boolean }>>();
  function trackSaid(row: Row, seeded = false) {
    if (row.kind === "said") trailingSaid.set(row.turnSequence, { row, seeded });
    if (row.kind === "tool" || row.kind === "outcome") {
      const previous = trailingSaid.get(row.turnSequence);
      trailingSaid.delete(row.turnSequence);
      return previous;
    }
    return undefined;
  }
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
      trailingSaid.delete(turnSequence);
      const target = openTurns.get(turnSequence);
      if (!target || history.rows.some((row) => row.kind === "outcome" && row.turnSequence === turnSequence)) continue;
      const message = `Keiyaku lost local execution of turn/${turnSequence} (${reason}); no outcome was recorded.`;
      item({ type: "error", id: `keiyaku:lost/${turnSequence}`, message });
      finish(target, "failed", message);
    }
  };
  const advance = (history: History, sequence: number, closed = false) => {
    if (sequence <= (turn?.sequence ?? 0)) return;
    failLost(history);
    turn = { sequence, closed };
    if (closed) return;
    openTurns.set(sequence, turn);
    emit({ type: "session.turn", sessionId, turnId: turnId(sequence), state: "started" });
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
  function flushOpening() {
    if (!opening?.registered || submissions > 0) return;
    const { latest, rows, lost, active, unreadable } = opening;
    opening = undefined;
    if (latest) mirror.publish({ ...latest, rows: [...rows.values()], lostTurns: [...lost.values()] }, false, active, true);
    if (unreadable) mirror.unreadable();
  }
  const mirror = {
    setCwd(path: string) { cwd = path; },
    holdOpening(signal: AbortSignal) {
      const held: Opening = { rows: new Map(), lost: new Map(), registered: false, unreadable: false };
      opening = held;
      signal.addEventListener("abort", () => {
        if (opening === held && !held.registered) opening = undefined;
      }, { once: true });
      return () => { if (opening === held) { held.registered = true; flushOpening(); } };
    },
    seed(history: History, activeTurnSequence?: number) {
      const { rows, coverage } = orderedFrame(history);
      covered = coverage;
      trailingSaid.clear();
      for (const { row } of rows) {
        trackSaid(row, true);
        if (row.kind === "tell") displayedTells.set(row.tellId, row.sequence);
        else if (row.kind === "adapter-diagnostic") observationWarning(row);
      }
      const sequence = latestTurn(history, activeTurnSequence);
      advance(history, sequence, ended(history, sequence));
    },
    hold() {
      submissions++;
      return (publish = true) => {
        submissions--;
        if (submissions === 0) {
          const frame = deferred;
          deferred = undefined;
          if (publish) flushOpening();
          else opening = undefined;
          if (frame && publish) mirror.publish(frame.history, frame.reannounce, frame.active);
        }
      };
    },
    currentTurnId: () => turn && !turn.closed ? turnId(turn.sequence) : undefined,
    refreshedTurnId(tellId: string) {
      const history = deferred?.history ?? opening?.latest;
      const rows = history?.rows;
      const tell = rows?.find((row) => row.kind === "tell" && row.tellId === tellId);
      const delivered = tell?.kind === "tell" ? tell.deliveries.at(-1)?.turnSequence : undefined;
      if (delivered === undefined || !rows?.some((row) => row.kind === "turn" && row.sequence === delivered)) return undefined;
      if (history && ended(history, delivered)) return undefined;
      if (turn?.sequence === delivered && turn.closed) return undefined;
      return turnId(delivered);
    },
    admit(row: AdmittedMessage, clientMessageId: string) {
      userMessage(row, clientMessageId);
    },
    cancel(reason: string) {
      opening = undefined;
      for (const target of openTurns.values()) finish(target, "canceled", reason);
    },
    observedTurn(): Readonly<{ cancel(reason: string): void }> | undefined {
      if (!turn || turn.closed) return undefined;
      const observed = turn;
      return { cancel(reason: string) {
        if (deferred && ended(deferred.history, observed.sequence)) return;
        finish(observed, "canceled", reason);
      } };
    },
    unreadable() {
      if (opening) { opening.unreadable = true; return; }
      if (deferred) deferred = { history: deferred.history, reannounce: false };
      if (!unhealthy) item({ type: "notification", level: "warning",
        id: `keiyaku:unreadable/${covered ? Math.min(...covered.signatures.keys()) : 0}`,
        message: "Keiyaku read surface unavailable; retaining the previous mirror." });
      unhealthy = true;
    },
    publish(input: History, reannounce = false, activeTurnSequence?: number, openingReplay = false) {
      if (opening) {
        // A bounded producer window can move before the host subscribes.
        // Keep the opening rows and the newest version of each observed fact.
        for (const row of input.rows) opening.rows.set(row.sequence, row);
        for (const lost of input.lostTurns ?? []) opening.lost.set(lost.turnSequence, lost);
        opening.latest = input;
        if (activeTurnSequence !== undefined) opening.active = activeTurnSequence;
        opening.unreadable = false;
        flushOpening();
        return;
      }
      // Hold racing reads until native Tell identity can replace the optimistic item.
      if (submissions > 0) {
        deferred = { history: input, reannounce: reannounce || deferred?.reannounce === true,
          active: activeTurnSequence ?? deferred?.active };
        return;
      }
      const settled = openingReplay ? new Set([
        ...input.rows.flatMap(row => row.kind === "outcome" ? [row.turnSequence] : []),
        ...(input.lostTurns ?? []).map(lost => lost.turnSequence),
      ]) : undefined;
      const { rows, coverage } = orderedFrame(input, covered?.high);
      const previous = turn;
      const latest = latestTurn(input, activeTurnSequence);
      const latestEnded = ended(input, latest);
      // When the newest start is outside the window, its own activity can
      // identify an open Turn. Do not fabricate starts for settled history.
      const latestStartMissing = !input.rows.some((row) => row.kind === "turn" && row.sequence === latest);
      const lowest = rows[0]?.row.sequence;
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
      if (covered && (input.hasEarlier || input.historyLost) &&
        (lowest === undefined || lowest > covered.high + 1)) trailingSaid.clear();
      for (const { row, signature } of rows) {
        if (latestStartMissing && !latestEnded && rowTurn(row) === latest) advance(input, latest);
        if (covered?.signatures.get(row.sequence) === signature) continue;
        const said = trackSaid(row);
        if (row.kind === "tell") {
          userMessage(row);
        } else if (row.kind === "turn") {
          // Fresh registration replays presentation, not the liveness of
          // Turns already known to have settled during the handoff.
          advance(input, row.sequence, settled?.has(row.sequence));
        } else if (row.kind === "tool") {
          const toolIdentity = `${row.turnSequence}/${row.toolId}`;
          const { call, result } = row;
          const failed = result?.status === "error";
          item({ type: "tool_call", id: `keiyaku:tool/${toolIdentity}`, callId: `tool/${toolIdentity}`, name: row.name,
            ...(row.mcp === undefined ? {} : { mcp: row.mcp }),
            detail: toolDetail(row), metadata: { turnSequence: row.turnSequence, sequence: row.sequence,
              ...(row.truncated === undefined ? {} : { truncated: row.truncated }), call, phase: row.phase,
              ...(result === undefined ? {} : { result }) },
            ...(failed ? { status: "failed", error: result ?? null }
              : { status: row.phase === "started" ? "running" : "completed", error: null }) }, row.at);
          const preview = imagePreview(row, cwd);
          if (preview !== undefined)
            item({ type: "assistant_message", id: `keiyaku:tool-image/${toolIdentity}`, text: preview }, row.at);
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
        } else if (row.kind === "permission") {
          const requests = row.requests.map(({ action, tool, resources }) =>
            [action, ...(tool ? [tool] : []), ...resources].join(" \u00b7 "));
          item({ type: "notification", id: `keiyaku:permission/${row.sequence}`, ...(requests.length === 0
            ? { level: "info", message: "Approval wait cleared" }
            : { level: "warning", message: `Awaiting approval: ${requests.join("; ")}${row.truncated ? " (clipped)" : ""}` }) }, row.at);
        } else if (row.kind === "outcome") {
          const id = `keiyaku:turn/${row.turnSequence}`;
          if (row.outcome.kind === "answered") {
            const answer = row.outcome.answer;
            if (said?.row.truncated && answer.startsWith(said.row.text)) {
              // A new host session has no text snapshot for history it skipped.
              const text = said.seeded ? answer.slice(said.row.text.length) : answer;
              if (text) item({ type: "assistant_message", id: `keiyaku:said/${said.row.sequence}`, text }, row.at);
            } else if (said?.row.text !== answer) item({ type: "assistant_message", id, text: answer }, row.at);
          } else if (row.outcome.kind === "failed") {
            item({ type: "error", id, message: row.outcome.diagnostic }, row.at);
          }
          finish(openTurns.get(row.turnSequence), row.outcome.kind === "answered" ? "completed" : row.outcome.kind,
            row.outcome.kind === "failed" ? row.outcome.diagnostic : undefined);
        }
      }
      advance(input, latest, latestEnded);
      failLost(input);
      covered = coverage;
      if (lowest !== undefined) for (const [id, sequence] of displayedTells) {
        if (sequence !== undefined && sequence < lowest) displayedTells.delete(id);
      }
      unhealthy = false;
      const current = turn;
      if (reannounce && current && current === previous && !current.closed && current.sequence === latest)
        emit({ type: "session.turn", sessionId, turnId: turnId(current.sequence), state: "started" });
    },
  };
  return mirror;
}
