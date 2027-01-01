import type { SessionConfigOption, SessionUpdate } from "@agentclientprotocol/sdk";
import { modelEvent, otherToolCall, type AgentEvent, type ToolCall, type TurnResult } from "../../provider.js";
import { acpToolOutput, emitAcpUpdate, type AcpEventState, type AcpToolRefinement } from "../acp/events.js";
import {
  fileChangeToolCall,
  finiteNumber,
  nonblank,
  object,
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
        { content: input.Append === true ? undefined : stringValue(input.Content) },
      );
    case "edit_file": {
      const edit = Array.isArray(input.Edits) && input.Edits.length === 1 ? object(input.Edits[0]) : undefined;
      return fileChangeToolCall("update", nonblank(input.Path), {
        oldText: stringValue(input.Target) ?? stringValue(edit?.Target),
        newText: stringValue(input.Replacement) ?? stringValue(edit?.Replacement),
      });
    }
    case "search_web":
      return searchToolCall(input.query, "web");
  }
  return undefined;
}

function nativeInvocation(name: string, rawInput: unknown) {
  const input = object(rawInput);
  if (name === "call_mcp_tool" && input !== undefined) {
    const server = nonblank(input.ServerName);
    const tool = nonblank(input.ToolName);
    if (server !== undefined && tool !== undefined) {
      return { call: otherToolCall(input.Arguments), mcp: { server, tool } };
    }
  }
  return { call: nativeCall(name, input) };
}

const relayed = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:.+$/iu;

const refineTool: AcpToolRefinement = (update, previous, finished) => {
  const name = nonblank(update.name) ?? previous?.name ?? nonblank(update.title) ?? "ACP tool";
  const observed = { name, ...nativeInvocation(name, update.rawInput) };
  if (!observed.call && !(finished && previous?.call)) return undefined;
  if (!finished) return observed;
  const command = name === "run_command" ? object(update.rawOutput) : undefined;
  return {
    ...observed,
    result: toolResult(
      update.status === "completed" ? "ok" : "error",
      stringValue(command?.output) ?? acpToolOutput(update),
      undefined,
      command?.exit_code,
    ),
  };
};

export function emitAntigravityUpdate(update: SessionUpdate, state: AcpEventState, emit: Emit): void {
  if (update.sessionUpdate === "config_option_update") {
    const model = currentModel(update.configOptions);
    if (model !== undefined) emit(modelEvent(model));
    return;
  }
  if (
    (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
    relayed.test(update.toolCallId)
  )
    return;
  emitAcpUpdate(update, state, emit, refineTool);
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
