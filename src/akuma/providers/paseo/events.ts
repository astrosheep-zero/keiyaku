import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import type { AgentRuntimeInfo, AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { otherToolCall, type AgentEvent, type ToolCall } from "../../provider.js";
import {
  fetchToolCall,
  fileChangeToolCall,
  nonblank,
  object,
  observedChange,
  observedTextContent,
  readToolCall,
  searchToolCall,
  stringValue,
  toolResult,
} from "../decode.js";
import { ToolObservations } from "../tool-observations.js";
import { providerTurn } from "../turn.js";

/**
 * The runtime's own confirmation at establishment, reported as a native
 * provider model id. The installed Paseo wire carries no mid-attempt model
 * change on this timeline subscription, so a later re-selection is not
 * observable here and is never invented.
 */
export function paseoRuntimeModel(info: AgentRuntimeInfo | undefined): string | undefined {
  return nonblank(info?.model);
}

type ToolCallItem = Extract<AgentTimelineItem, { type: "tool_call" }>;
type ToolCallDetail = ToolCallItem["detail"];
type Emit = (event: AgentEvent) => void;

/**
 * The observed result text one native detail carries. A detail that observes no
 * text stays absent; a present empty string remains observed and empty.
 */
function detailOutput(detail: ToolCallDetail): string | undefined {
  if (detail.type === "shell") return stringValue(detail.output);
  if (detail.type === "read" || detail.type === "search") return stringValue(detail.content);
  if (detail.type === "fetch") return stringValue(detail.result);
  if (detail.type === "unknown")
    return observedTextContent(detail.output) ?? observedTextContent(object(detail.output)?.content);
  return undefined;
}

function structuralCall(detail: ToolCallDetail): ToolCall | undefined {
  switch (detail.type) {
    case "shell":
      return { kind: "run", command: detail.command };
    case "read":
      return readToolCall(detail.filePath, detail.offset, detail.limit);
    case "fetch":
      return fetchToolCall(detail.url, detail.prompt);
    case "edit":
      return fileChangeToolCall("unspecified", nonblank(detail.filePath), {
        oldText: detail.oldString,
        newText: detail.newString,
      });
    case "write":
      return fileChangeToolCall("unspecified", nonblank(detail.filePath), { content: detail.content });
    case "search":
      return searchToolCall(
        detail.query,
        detail.toolName === "web_search" ? "web" : detail.toolName === "glob" ? "files" : "content",
      );
    default:
      return undefined;
  }
}

function unknownCall(item: ToolCallItem, provider: string, canAdmit: boolean): ToolCall | undefined {
  if (item.detail.type !== "unknown") return undefined;
  const { input } = item.detail;
  // Claude's running cards have no completeness marker; cancellation can
  // replay the same partial cache, and the mapper uses null for absence.
  const provisional =
    provider === "claude" && (item.status === "running" || item.status === "canceled" || input === null);
  return otherToolCall(canAdmit && !provisional ? input : undefined);
}

function completedToolCall(
  detail: ToolCallDetail,
  observed: ReturnType<ToolObservations["get"]>,
  ambiguousEdit: boolean,
): ToolCall {
  const previous = observed?.call;
  const fallback = previous ?? otherToolCall();
  const change = previous?.kind === "fileChange" ? previous.changes[0] : undefined;
  switch (detail.type) {
    case "fetch":
      return fetchToolCall(detail.url, detail.prompt) ?? fallback;
    case "write": {
      if (previous !== undefined && previous.kind !== "other" && change?.path !== detail.filePath) return fallback;
      const content = detail.content ?? change?.content;
      return fileChangeToolCall("unspecified", nonblank(detail.filePath), { content }) ?? fallback;
    }
    case "edit": {
      if (ambiguousEdit || change?.path !== detail.filePath) return fallback;
      return detail.unifiedDiff === undefined
        ? (structuralCall(detail) ?? fallback)
        : { kind: "fileChange", changes: [observedChange(change.op, change.path, detail.unifiedDiff)] };
    }
    default:
      return fallback;
  }
}

function narrateToolCall(item: ToolCallItem, provider: string, tools: ToolObservations): void {
  const observed = tools.get(item.callId);
  if (observed?.phase === "completed") return;
  const { detail } = item;
  const server = nonblank(item.mcp?.server);
  const tool = nonblank(item.mcp?.tool);
  const fields = { name: item.name, ...(server === undefined || tool === undefined ? {} : { mcp: { server, tool } }) };
  // The ACP mapper's edit/delete projection substitutes its display title
  // for a missing path and puts ordinary result text in the patch field.
  const ambiguousEdit = detail.type === "edit" && (item.metadata?.kind === "edit" || item.metadata?.kind === "delete");
  const generic = unknownCall(item, provider, item.status === "running" || observed !== undefined);
  if (item.status === "running") {
    const call = generic ?? (ambiguousEdit ? undefined : structuralCall(detail));
    tools.start(item.callId, { ...fields, call: call ?? otherToolCall() });
    return;
  }
  tools.finish(
    item.callId,
    { ...fields, call: generic ?? completedToolCall(detail, observed, ambiguousEdit) },
    toolResult(
      item.status === "completed" ? "ok" : "error",
      detailOutput(detail),
      undefined,
      detail.type === "shell" ? detail.exitCode : undefined,
    ),
  );
}

function timelineNarration(
  { item, provider }: Extract<AgentStreamEventPayload, { type: "timeline" }>,
  tools: ToolObservations,
  emit: Emit,
): void {
  if (item.type === "tool_call") return narrateToolCall(item, provider, tools);
  if (item.type === "error") return emit({ type: "note", text: item.message });
  if (item.type === "compaction" && item.status === "completed") emit({ type: "note", text: "Context compacted" });
}

/** Live fragments belong to a canonical admitted turn, not agent-wide status. */
export class PaseoTurn {
  readonly outcome = providerTurn();
  readonly admission: Promise<string>;
  private admit!: (turnId: string) => void;
  private rejectAdmission!: (error: unknown) => void;
  private turnId: string | undefined;
  private readonly messages: Array<{ id?: string; text: string }> = [];
  private readonly messagesById = new Map<string, { text: string }>();
  private readonly tools = new ToolObservations((event) => this.outcome.events.emit(event));
  private answer = "";
  private assistantContiguous = false;

  constructor(readonly messageId: string) {
    this.admission = new Promise((resolve, reject) => {
      this.admit = resolve;
      this.rejectAdmission = reject;
    });
    void this.admission.catch(() => undefined);
  }

  receive(event: AgentStreamEventPayload): void {
    if (this.outcome.terminal) return;
    if (
      event.type === "timeline" &&
      event.item.type === "user_message" &&
      event.item.clientMessageId === this.messageId
    ) {
      if (event.turnId === undefined) throw new Error("Paseo native admission omitted turnId");
      if (this.turnId !== undefined) {
        if (this.turnId !== event.turnId) throw new Error("Paseo canonical admission changed native turn");
        return;
      }
      this.turnId = event.turnId;
      this.admit(event.turnId);
      return;
    }
    if (!("turnId" in event) || this.turnId === undefined || event.turnId !== this.turnId) return;
    if (event.type === "timeline") {
      if (event.item.type === "assistant_message") this.appendAssistant(event.item);
      else {
        this.assistantContiguous = false;
        timelineNarration(event, this.tools, (narration) => this.outcome.events.emit(narration));
      }
    } else if (event.type === "turn_completed" || event.type === "turn_failed" || event.type === "turn_canceled") {
      for (const message of this.messages) this.outcome.events.emit({ type: "assistant", text: message.text });
      this.outcome.finish(
        event.type === "turn_completed"
          ? { kind: "answered", answer: this.answer, historyId: this.turnId }
          : { kind: "failed", diagnostic: event.type === "turn_failed" ? event.error : event.reason },
      );
    }
  }

  private appendAssistant(item: Extract<AgentTimelineItem, { type: "assistant_message" }>): void {
    // Native final text is the last contiguous assistant segment; narration keeps all messages.
    this.answer = this.assistantContiguous ? this.answer + item.text : item.text;
    const previous =
      item.messageId === undefined
        ? this.assistantContiguous
          ? this.messages.at(-1)
          : undefined
        : this.messagesById.get(item.messageId);
    this.assistantContiguous = true;
    if (previous !== undefined) previous.text += item.text;
    else {
      const message = { ...(item.messageId === undefined ? {} : { id: item.messageId }), text: item.text };
      this.messages.push(message);
      if (item.messageId !== undefined) this.messagesById.set(item.messageId, message);
    }
  }

  fail(error: unknown): boolean {
    if (!this.outcome.fail(error)) return false;
    this.rejectAdmission(error);
    return true;
  }
}
