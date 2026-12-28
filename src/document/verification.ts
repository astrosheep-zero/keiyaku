import { directChildren, sectionContent } from "../markdown/query.js";
import type { DocumentNode, MarkdownBlockNode, SectionNode } from "../markdown/types.js";
import { formatDuration, parseDuration } from "../duration.js";
import type { VerificationDeclaration } from "../verification/declaration.js";

export class VerificationDocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerificationDocumentError";
  }
}

export type DecodedVerification = Readonly<{
  readonly declarations: readonly VerificationDeclaration[];
  readonly body: string;
}>;

function* nestedBlocks(nodes: readonly MarkdownBlockNode[]): Generator<MarkdownBlockNode> {
  for (const node of nodes) {
    yield node;
    if (node.type === "list") for (const item of node.items) yield* nestedBlocks(item.children);
  }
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

function decodeExecutor(
  info: string,
  lines: readonly string[],
  options: Readonly<{ requireTimeout?: boolean }>,
): VerificationDeclaration {
  const match = /^(bash|zsh|pwsh)(?:[ \t]+timeout=([^\s]+))?$/.exec(info);
  if (match === null) {
    throw new VerificationDocumentError(
      options.requireTimeout === true
        ? "Verification fences must be closed and use bash, zsh, or pwsh with timeout=<duration>"
        : "Verification fences must be closed and use bash, zsh, or pwsh with optional timeout=<duration>",
    );
  }
  const script = lines.slice(1, -1).join("\n");
  if (script.trim().length === 0) throw new VerificationDocumentError("Verification scripts must be nonblank");
  const duration = match[2] === undefined ? undefined : parseDuration(match[2]);
  if (duration?.kind === "invalid") {
    throw new VerificationDocumentError("Verification timeout must be an integer duration with unit ms, s, m, or h");
  }
  if (duration?.kind === "overflow" || (duration?.kind === "parsed" && duration.milliseconds > 2_147_483_647)) {
    throw new VerificationDocumentError("Verification timeout exceeds the supported process duration");
  }
  if (duration?.kind === "parsed" && duration.milliseconds === 0) {
    throw new VerificationDocumentError("Verification timeout must be positive");
  }
  if (options.requireTimeout === true && duration === undefined) {
    throw new VerificationDocumentError("Verification declarations must specify timeout=<duration>");
  }
  return {
    executor: match[1] as VerificationDeclaration["executor"],
    script,
    ...(duration === undefined ? {} : { timeoutMs: duration.milliseconds }),
  };
}

const EXECUTORS = new Set(["bash", "zsh", "pwsh"]);

export function decodeVerification(
  document: DocumentNode,
  section: SectionNode,
  options: Readonly<{ requireTimeout?: boolean }> = {},
): DecodedVerification {
  for (const block of nestedBlocks(section.children)) {
    if (block.type === "code_block" && !block.closed) {
      throw new VerificationDocumentError("Verification fences must be closed");
    }
  }
  const content = sectionContent(document, section);
  const declarations: VerificationDeclaration[] = [];
  const replacements: { start: number; end: number; text: string }[] = [];
  for (const block of directChildren(section, "code_block")) {
    const info = block.info.trim();
    if (!EXECUTORS.has(/^([^\s]+)/.exec(info)?.[1] ?? "")) continue;
    const declaration = decodeExecutor(info, block.lines, options);
    declarations.push(declaration);
    const raw = document.source.slice(block.span.start, block.span.end);
    replacements.push({
      start: block.span.start - section.contentStart,
      end: block.span.end - section.contentStart,
      text: `${renderVerificationFence(declaration)}${/\r?\n$/u.exec(raw)?.[0] ?? ""}`,
    });
  }
  if (replacements.length === 0) return { declarations, body: content };
  let body = "";
  let cursor = 0;
  for (const replacement of replacements) {
    body += content.slice(cursor, replacement.start) + replacement.text;
    cursor = replacement.end;
  }
  return { declarations, body: body + content.slice(cursor) };
}
