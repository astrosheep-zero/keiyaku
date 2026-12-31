import type { SessionConfigOption, SessionUpdate, ToolCallUpdate } from "@agentclientprotocol/sdk";
import { modelEvent, otherToolCall, type AgentEvent, type ToolCall, type TurnResult } from "../../provider.js";
import { emitAcpUpdate, flushAcpEvents, type AcpEventState } from "../acp/events.js";
import {
  fileChangeToolCall,
  finiteNumber,
  nonblank,
  object,
  observedTextBlocks,
  readToolCall,
  searchToolCall,
  stringValue,
  toolResult,
} from "../decode.js";

type Emit = (event: AgentEvent) => void;

export function currentModel(configOptions: SessionConfigOption[] | null | undefined): string | undefined {
  return nonblank(configOptions?.find((option) => option.id === "model")?.currentValue);
}

function fileRead(input: Readonly<Record<string, unknown>>): ToolCall | undefined {
  const start = finiteNumber(input.StartLine);
  const end = finiteNumber(input.EndLine);
  const count =
    start !== undefined && Number.isSafeInteger(start) && start >= 1 && end !== undefined ? end - start + 1 : undefined;
  return readToolCall(input.Path, start, count);
}

function nativeCall(name: string, input: Readonly<Record<string, unknown>> | undefined): ToolCall | undefined {
  if (!input) return undefined;
  switch (name) {
    case "run_command": {
      const command = nonblank(input.CommandLine);
      return command === undefined ? undefined : { kind: "run", command };
    }
    case "read_file":
      return fileRead(input);
    case "write_file":
      return fileChangeToolCall(
        input.Append === true ? "update" : input.Overwrite === true ? "unspecified" : "add",
        nonblank(input.Path),
        input.Append === true ? undefined : stringValue(input.Content),
      );
    case "edit_file":
      return fileChangeToolCall("update", nonblank(input.Path));
    case "search_web":
      return searchToolCall(input.query, "web");
    case "call_mcp_tool": {
      const server = nonblank(input.ServerName);
      const tool = nonblank(input.ToolName);
      if (server && tool) return otherToolCall(server + "/" + tool, input.Arguments);
    }
  }
  return undefined;
}

function nativeResult(update: ToolCallUpdate, name: string) {
  const command = name === "run_command" ? object(update.rawOutput) : undefined;
  const blocks = update.content?.flatMap((entry) => (entry.type === "content" ? [entry.content] : []));
  const output = stringValue(command?.output) ?? observedTextBlocks(blocks, "") ?? stringValue(update.rawOutput);
  return toolResult(update.status === "completed" ? "ok" : "error", output, undefined, command?.exit_code);
}

const relayed = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:.+$/iu;

function toolName(update: ToolCallUpdate, previous?: string) {
  return nonblank(update.name) ?? previous ?? nonblank(update.title) ?? "ACP tool";
}

export function emitAntigravityUpdate(update: SessionUpdate, state: AcpEventState, emit: Emit): void {
  if (update.sessionUpdate === "config_option_update") {
    const model = currentModel(update.configOptions);
    if (model !== undefined) emit(modelEvent(model));
    return;
  }
  // Standard ACP owns text assembly, including answer reset at each new message id.
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
    return emitTool(update, state, emit);
  emitAcpUpdate(update, state, emit);
}

function emitTool(
  update: Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>,
  state: AcpEventState,
  emit: Emit,
): void {
  const id = update.toolCallId;
  const previous = state.tools.get(id);
  if (relayed.test(id) || previous?.phase === "completed") return;
  const name = toolName(update, previous?.name);
  const call = nativeCall(name, object(update.rawInput));
  const finished = update.status === "completed" || update.status === "failed";
  if (!call && !(finished && previous?.call)) return emitAcpUpdate(update, state, emit);
  if (finished) {
    flushAcpEvents(state, emit);
    state.tools.finish(id, call ? { name, call } : undefined, nativeResult(update, name));
  } else if (call && (previous || update.sessionUpdate === "tool_call")) {
    if (!previous) flushAcpEvents(state, emit);
    state.tools.start(id, { name, call });
  }
}

export function parseTurnError(answer: string): string | undefined {
  const text = answer.trim();
  // After streamed prose, only a warning on the final line can signal a failure.
  const clause = /(?:^|\r?\n)\u26a0\ufe0f?[ \t]+(.+)$/u.exec(text)?.[1] ?? text;
  return /^(?:[A-Z][A-Z0-9_]+ \(code \d+\)|agent executor error|failed to construct executor):/u.test(clause)
    ? clause
    : undefined;
}

export function answerResult(state: AcpEventState, endTurn: boolean): TurnResult {
  const diagnostic = endTurn ? parseTurnError(state.answer) : undefined;
  if (diagnostic) return { kind: "failed", diagnostic };
  const historyId = nonblank(state.assistantMessageId);
  return { kind: "answered", answer: state.answer, ...(historyId === undefined ? {} : { historyId }) };
}
