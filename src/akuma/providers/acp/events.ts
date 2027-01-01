import type { SessionUpdate, ToolCallLocation } from "@agentclientprotocol/sdk";
import {
  otherToolCall,
  type AgentEvent,
  type McpToolIdentity,
  type ToolCall,
  type ToolResult,
} from "../../provider.js";
import {
  nonblank,
  object,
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

function standardCall(update: AcpToolUpdate): ToolCall | undefined {
  if (update.kind === "read") return locationCall(update.locations);
  const input = object(update.rawInput);
  if (update.kind === "search") {
    return searchToolCall(input?.query, input?.scope, { path: input?.path, glob: input?.glob });
  }
  const command = update.kind === "execute" ? nonblank(input?.command) : undefined;
  return command === undefined ? undefined : { kind: "run", command };
}

export type AcpToolRefinement = (
  update: AcpToolUpdate,
  previous: ReturnType<ToolObservations["get"]>,
  finished: boolean,
) => { name: string; call: ToolCall | undefined; mcp?: McpToolIdentity; result?: ToolResult } | undefined;

function standardObservation(update: AcpToolUpdate, previous?: string): NonNullable<ReturnType<AcpToolRefinement>> {
  const name = nonblank(update.name) ?? nonblank(update.title) ?? previous ?? "ACP tool";
  return { name, call: standardCall(update) ?? otherToolCall(name, update.rawInput) };
}

function emitAcpTool(update: AcpToolUpdate, state: AcpEventState, emit: Emit, refine?: AcpToolRefinement): void {
  const id = update.toolCallId;
  const previous = state.tools.get(id);
  const finished = update.status === "completed" || update.status === "failed";
  if (previous?.phase === "completed" || (!finished && !previous && update.sessionUpdate === "tool_call_update"))
    return;
  const { name, call, mcp, result } =
    refine?.(update, previous, finished) ?? standardObservation(update, previous?.name);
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
