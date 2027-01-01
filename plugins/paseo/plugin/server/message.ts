import type { ProviderEvent, ProviderPrompt } from "@getpaseo/plugin/server/provider";
import { renderPromptAttachmentAsText } from "@getpaseo/protocol/prompt-attachment-text";
import type { TellAdmission } from "./keiyaku.js";
export type { TellAdmission };
export type AdmittedMessage = Readonly<{ tellId: string; text: string; sequence?: number; at?: string }>;
export type TellImageInput = Readonly<{ data: string; mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp" }>;
export type ExtractedMessage = Readonly<{ text: string; images?: readonly TellImageInput[] }>;
/** Submit one Tell and return its admission receipt. */
export type Tell = (world: string, akuId: string, signal: AbortSignal, text: string, images?: readonly TellImageInput[]) => Promise<TellAdmission>;
type PromptResult = Extract<ProviderEvent, { type: "session.prompt_result" }>["result"];

export function extractMessage(prompt: ProviderPrompt): ExtractedMessage {
  // Paseo requests stale permission cleanup on ordinary steering. This mirror
  // owns no permission requests, so there is nothing to clear.
  if (prompt.outputSchema !== undefined) {
    throw new Error("Keiyaku messages do not support output schemas");
  }
  if (prompt.input.type !== "message") {
    throw new Error("Keiyaku messages do not support commands");
  }
  const parts: string[] = [];
  const images: TellImageInput[] = [];
  for (const part of prompt.input.content) {
    if (part.type === "image") {
      const { data, mimeType } = part;
      if (mimeType !== "image/png" && mimeType !== "image/jpeg" && mimeType !== "image/gif" && mimeType !== "image/webp")
        throw new Error("Unsupported image attachment MIME type; Keiyaku supports PNG, JPEG, GIF, and WebP");
      if (typeof data !== "string" || data.length === 0)
        throw new Error("Keiyaku image attachments require nonempty data");
      images.push({ data, mimeType });
    } else {
      const block = part.type === "text" && !("mimeType" in part) ? part.text : renderPromptAttachmentAsText(part);
      if (block.trim()) parts.push(block);
    }
  }
  if (parts.length === 0 && images.length === 0) throw new Error("Keiyaku messages require nonblank text or image attachments");
  return { text: parts.join("\n\n"), ...(images.length === 0 ? {} : { images }) };
}

/**
 * Map one admitted Tell to its Paseo presentation. Paseo steering acknowledges
 * durable input acceptance, never native delivery: the observed Turn is a host
 * presentation correlation, never a Heart binding.
 */
export function tellPresentation(admitted: TellAdmission, text: string, steerTurnId?: string): { row: AdmittedMessage; result: PromptResult } {
  const row = { tellId: admitted.tellId, text };
  const diagnostics = [...admitted.warnings ?? [], ...(admitted.kind === "failed" ? admitted.errors : [])];
  for (const detail of diagnostics) console.warn(`Keiyaku Tell ${admitted.tellId} recorded; ${detail}`);
  return { row, result: steerTurnId === undefined ? { type: "completed" } : { type: "steer", turnId: steerTurnId } };
}
