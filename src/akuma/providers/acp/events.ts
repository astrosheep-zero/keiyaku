import type { SessionUpdate, ToolCallLocation } from "@agentclientprotocol/sdk";
import {
  otherToolCall,
  type AgentEvent,
  type McpToolIdentity,
  type ToolCall,
  type ToolResult,
} from "../../provider.js";
import {
  fetchToolCall,
  fileChangeToolCall,
  nonblank,
  object,
  observedChange,
  observedTextBlocks,
  readToolCall,
  searchToolCall,
  stringValue,
  toolResult,
} from "../decode.js";
import { ToolObservations } from "../tool-observations.js";

type Emit = (event: AgentEvent) => void;
type OpenBlock = { type: "assistant" | "thought"; text: string };
type AcpToolUpdate = Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>;
export type AcpEventState = {
  answer: string;
  assistantMessageId: string | null;
  open: OpenBlock | null;
  tools: ToolObservations;
};

export function createAcpEventState(emit: Emit): AcpEventState {
  return { answer: "", assistantMessageId: null, open: null, tools: new ToolObservations(emit) };
}

export function flushAcpEvents(state: AcpEventState, emit: Emit): void {
  const block = state.open;
  state.open = null;
  if (block !== null) emit(block);
}

function appendBlock(
  state: AcpEventState,
  type: OpenBlock["type"],
  text: string,
  emit: Emit,
  messageId?: string,
): void {
  const newMessage = type === "assistant" && messageId !== undefined && state.assistantMessageId !== messageId;
  if (state.open !== null && (state.open.type !== type || newMessage)) flushAcpEvents(state, emit);
  if (type === "assistant") {
    state.answer = `${newMessage ? "" : state.answer}${text}`;
    if (messageId !== undefined) state.assistantMessageId = messageId;
  }
  if (state.open === null) state.open = { type, text };
  else state.open.text += text;
}

function locationCall(locations: readonly ToolCallLocation[] | null | undefined): ToolCall | undefined {
  return (locations ?? [])
    .map((location) => readToolCall(location.path, location.line))
    .find((call) => call !== undefined);
}

/** Only native text blocks or a raw string are observed output. */
export function acpToolOutput(update: AcpToolUpdate): string | undefined {
  const blocks = update.content?.flatMap((entry) => (entry.type === "content" ? [entry.content] : []));
  return observedTextBlocks(blocks, "") ?? stringValue(update.rawOutput);
}

function fileChange(update: AcpToolUpdate, op: "update" | "delete"): ToolCall | undefined {
  const input = object(update.rawInput);
  const path =
    nonblank(update.locations?.[0]?.path) ??
    nonblank(input?.filePath) ??
    nonblank(input?.path) ??
    nonblank(input?.file);
  const oldText = stringValue(input?.oldString) ?? stringValue(input?.oldText);
  const newText = stringValue(input?.newString) ?? stringValue(input?.newText);
  const diffs = update.content?.filter((entry) => entry.type === "diff") ?? [];
  const changes = diffs.flatMap((diff) => {
    const single = diffs.length === 1;
    const file = nonblank(diff.path) ?? (single ? path : undefined);
    return file === undefined
      ? []
      : [
          observedChange(op, file, undefined, undefined, {
            oldText: stringValue(diff.oldText) ?? (single ? oldText : undefined),
            newText: stringValue(diff.newText) ?? (single ? newText : undefined),
          }),
        ];
  });
  return changes.length === 0 ? fileChangeToolCall(op, path, { oldText, newText }) : { kind: "fileChange", changes };
}

function standardCall(update: AcpToolUpdate, kind: AcpToolUpdate["kind"]): ToolCall | undefined {
  const input = object(update.rawInput);
  switch (kind) {
    case "read":
      return locationCall(update.locations);
    case "edit":
      return fileChange(update, "update");
    case "delete":
      return fileChange(update, "delete");
    case "fetch":
      return fetchToolCall(input?.url, input?.prompt);
    case "search":
      return searchToolCall(input?.query, input?.scope, { path: input?.path, glob: input?.glob });
    case "execute": {
      const command = nonblank(input?.command);
      return command === undefined ? undefined : { kind: "run", command };
    }
  }
  return undefined;
}

export type AcpToolRefinement = (
  update: AcpToolUpdate,
  previous: ReturnType<ToolObservations["get"]>,
  finished: boolean,
) => { name: string; call: ToolCall | undefined; mcp?: McpToolIdentity; result?: ToolResult } | undefined;

function standardObservation(
  update: AcpToolUpdate,
  previous: ReturnType<ToolObservations["get"]>,
): NonNullable<ReturnType<AcpToolRefinement>> {
  const name = nonblank(update.name) ?? nonblank(update.title) ?? previous?.name ?? "ACP tool";
  const call = previous?.call;
  const op = call?.kind === "fileChange" ? call.changes[0]?.op : undefined;
  // ACP updates may supply diff content without repeating the invocation kind.
  const kind =
    update.kind ??
    (op === "delete" ? "delete" : op === "update" ? "edit" : call?.kind === "fetch" ? "fetch" : undefined);
  return { name, call: standardCall(update, kind) ?? otherToolCall(update.rawInput) };
}

function emitAcpTool(update: AcpToolUpdate, state: AcpEventState, emit: Emit, refine?: AcpToolRefinement): void {
  const id = update.toolCallId;
  const previous = state.tools.get(id);
  const finished = update.status === "completed" || update.status === "failed";
  if (previous?.phase === "completed" || (!finished && !previous && update.sessionUpdate === "tool_call_update"))
    return;
  const { name, call, mcp, result } = refine?.(update, previous, finished) ?? standardObservation(update, previous);
  const observed = call === undefined ? undefined : { name, call, ...(mcp === undefined ? {} : { mcp }) };
  if (finished || previous?.phase !== "started") flushAcpEvents(state, emit);
  if (finished) {
    state.tools.finish(
      id,
      observed,
      result ?? toolResult(update.status === "completed" ? "ok" : "error", acpToolOutput(update)),
    );
  } else if (observed) state.tools.start(id, observed);
}

export function emitAcpUpdate(
  update: SessionUpdate,
  state: AcpEventState,
  emit: Emit,
  refine?: AcpToolRefinement,
): void {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      if (update.content.type === "text")
        appendBlock(state, "assistant", update.content.text, emit, update.messageId ?? undefined);
      return;
    case "agent_thought_chunk":
      if (update.content.type === "text") appendBlock(state, "thought", update.content.text, emit);
      return;
    case "tool_call":
    case "tool_call_update":
      return emitAcpTool(update, state, emit, refine);
    case "user_message_chunk":
      flushAcpEvents(state, emit);
      return;
  }
}
