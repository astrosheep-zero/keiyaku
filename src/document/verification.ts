import { directChildren } from "../markdown/query.js";
import type { MarkdownBlockNode, SectionNode } from "../markdown/types.js";
import { formatDuration, parseDuration } from "../duration.js";
import type { VerificationDeclaration } from "../verification/declaration.js";
import { contractDocumentRefusal as refusal } from "./envelope.js";

function hasUnclosedFence(nodes: readonly MarkdownBlockNode[]): boolean {
  return nodes.some((node) =>
    node.type === "code_block"
      ? !node.closed
      : node.type === "list" && node.items.some((item) => hasUnclosedFence(item.children)),
  );
}

export function requireVerificationTimeout(declaration: VerificationDeclaration): void {
  if (declaration.timeoutMs === undefined) refusal("Verification declarations must specify timeout=<duration>");
}

function renderVerificationFence(declaration: VerificationDeclaration): string {
  const marker = (["`", "~"] as const)
    .map((delimiter) => ({
      delimiter,
      length: Math.max(
        3,
        ...declaration.script.split("\n").map((line) => {
          const match = new RegExp(`^ {0,3}\\${delimiter}+`).exec(line);
          return (match?.[0].trim().length ?? 0) + 1;
        }),
      ),
    }))
    .sort((left, right) => left.length - right.length)[0]!;
  const boundary = marker.delimiter.repeat(marker.length);
  const timeout = declaration.timeoutMs === undefined ? "" : ` timeout=${formatDuration(declaration.timeoutMs)}`;
  return `${boundary}${declaration.executor}${timeout}\n${declaration.script}\n${boundary}`;
}

function decodeExecutor(info: string, lines: readonly string[], requireTimeout: boolean): VerificationDeclaration {
  const match = /^(bash|zsh|pwsh)(?:[ \t]+timeout=([^\s]+))?$/.exec(info);
  if (match === null) {
    refusal(
      requireTimeout
        ? "Verification fences must be closed and use bash, zsh, or pwsh with timeout=<duration>"
        : "Verification fences must be closed and use bash, zsh, or pwsh with optional timeout=<duration>",
    );
  }
  const script = lines.slice(1, -1).join("\n");
  if (script.trim().length === 0) refusal("Verification scripts must be nonblank");
  const duration = match[2] === undefined ? undefined : parseDuration(match[2]);
  if (duration?.kind === "invalid") {
    refusal("Verification timeout must be an integer duration with unit ms, s, m, or h");
  }
  if (duration?.kind === "overflow" || (duration?.kind === "parsed" && duration.milliseconds > 2_147_483_647)) {
    refusal("Verification timeout exceeds the supported process duration");
  }
  if (duration?.milliseconds === 0) refusal("Verification timeout must be positive");
  const declaration: VerificationDeclaration = {
    executor: match[1] as VerificationDeclaration["executor"],
    script,
    ...(duration === undefined ? {} : { timeoutMs: duration.milliseconds }),
  };
  if (requireTimeout) requireVerificationTimeout(declaration);
  return declaration;
}

const EXECUTORS = new Set(["bash", "zsh", "pwsh"]);

export function decodeVerification(section: SectionNode, content: string, requireTimeout: boolean) {
  if (hasUnclosedFence(section.children)) refusal("Verification fences must be closed");
  const declarations: VerificationDeclaration[] = [];
  let body = "";
  let cursor = 0;
  for (const block of directChildren(section, "code_block")) {
    const info = block.info.trim();
    if (!EXECUTORS.has(/^([^\s]+)/.exec(info)?.[1] ?? "")) continue;
    const declaration = decodeExecutor(info, block.lines, requireTimeout);
    declarations.push(declaration);
    const start = block.span.start - section.contentStart;
    const end = block.span.end - section.contentStart;
    const ending = /\r?\n$/u.exec(content.slice(start, end))?.[0] ?? "";
    body += content.slice(cursor, start) + renderVerificationFence(declaration) + ending;
    cursor = end;
  }
  return { declarations, body: body + content.slice(cursor) };
}
