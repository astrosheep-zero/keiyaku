import { isAlias, isMap, isScalar, isSeq, parseDocument, type Node, type Pair } from "yaml";
import {
  MarkdownParseError,
  type FenceToken,
  type FrontmatterValue,
  type MarkdownToken,
  type SourceSpan,
} from "./types.js";

type SourceLine = Readonly<{ text: string; raw: string; span: SourceSpan }>;

function leadingSpaces(line: string): number {
  let index = 0;
  while (line[index] === " ") index += 1;
  return index;
}

function fenceToken(line: SourceLine, indent: number, active?: FenceToken): FenceToken | null {
  if (indent > 3) return null;
  const marker = /^(`{3,}|~{3,})/.exec(line.text.slice(indent))?.[0];
  if (marker === undefined) return null;
  const delimiter = marker[0] as FenceToken["delimiter"];
  const length = marker.length;
  const suffix = line.text.slice(indent + length);
  const closing = /^[ \t]*$/.test(suffix);
  const info = suffix.trim();
  if (active === undefined) {
    if (delimiter === "`" && info.includes("`")) return null;
  } else if (!closing || delimiter !== active.delimiter || length < active.length) return null;
  // A bare final CR is not a line ending in the AST.
  return {
    type: "fence",
    raw: line.raw,
    span: line.span,
    indent,
    delimiter,
    length,
    info,
    closing: closing && !line.raw.endsWith("\r"),
  };
}

function sourceLines(source: string, start: number): readonly SourceLine[] {
  const lines: SourceLine[] = [];
  let cursor = start;
  while (cursor < source.length) {
    const newline = source.indexOf("\n", cursor);
    const end = newline === -1 ? source.length : newline + 1;
    const raw = source.slice(cursor, end);
    const withoutNewline = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
    const text = withoutNewline.endsWith("\r") ? withoutNewline.slice(0, -1) : withoutNewline;
    lines.push({ text, raw, span: { start: cursor, end } });
    cursor = end;
  }
  return lines;
}

function header(line: string): Readonly<{ level: number; text: string }> | null {
  let level = 0;
  while (line[level] === "#") level += 1;
  if (level === 0 || (line[level] !== " " && line[level] !== "\t")) return null;
  const text = line
    .slice(level)
    .trim()
    .replace(/[ \t]+#+[ \t]*$/, "")
    .trimEnd();
  return text.length === 0 ? null : { level, text };
}

function listMarker(line: string, indent: number) {
  let end = indent;
  let ordered = false;
  const first = line[end];
  if (first === "-" || first === "*" || first === "+") {
    end += 1;
  } else if (first !== undefined && first >= "0" && first <= "9") {
    while (line[end] !== undefined && line[end]! >= "0" && line[end]! <= "9") end += 1;
    if (line[end] !== "." && line[end] !== ")") return null;
    end += 1;
    ordered = true;
  } else {
    return null;
  }
  if (line[end] !== " " && line[end] !== "\t") return null;
  const marker = line.slice(indent, end);
  while (line[end] === " " || line[end] === "\t") end += 1;
  return { indent, marker, ordered, bodyStart: end };
}

function blockquote(line: string, spaces: number) {
  if (spaces > 3 || line[spaces] !== ">") return null;
  let end = spaces + 1;
  if (line[end] === " ") end += 1;
  return { marker: line.slice(0, end), body: line.slice(end) };
}

function validateFrontmatterNode(node: Node | null | undefined): void {
  if (node == null) return;
  if (isAlias(node) || ("anchor" in node && Boolean(node.anchor)) || ("tag" in node && Boolean(node.tag))) {
    throw new MarkdownParseError("frontmatter aliases, anchors, and explicit tags are not supported");
  }
  if (isMap(node)) {
    for (const item of node.items) {
      const pair = item as Pair;
      validateFrontmatterNode(pair.key as Node);
      validateFrontmatterNode(pair.value as Node | null);
    }
    return;
  }
  if (isSeq(node)) {
    for (const item of node.items) validateFrontmatterNode(item as Node | null);
    return;
  }
  if (!isScalar(node)) throw new MarkdownParseError("unsupported frontmatter value");
}

function frontmatterValue(value: unknown): FrontmatterValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(frontmatterValue);
  if (typeof value === "object" && value !== null) {
    const record: Record<string, FrontmatterValue> = {};
    for (const [key, item] of Object.entries(value)) record[key] = frontmatterValue(item);
    return record;
  }
  throw new MarkdownParseError("unsupported frontmatter value");
}

function parserDiagnostics(errors: readonly Readonly<{ message: string; pos: [number, number] }>[]): readonly string[] {
  return [...errors]
    .sort((left, right) => left.pos[0] - right.pos[0] || left.pos[1] - right.pos[1])
    .map((error) => error.message);
}

function parseFrontmatter(source: string): Readonly<Record<string, FrontmatterValue>> {
  const parsed = parseDocument(source, { merge: false, prettyErrors: false, strict: true, uniqueKeys: true });
  if (parsed.errors.length > 0) {
    const diagnostics = parserDiagnostics(parsed.errors);
    throw new MarkdownParseError(diagnostics.join("\n"), diagnostics);
  }
  validateFrontmatterNode(parsed.contents);
  if (!isMap(parsed.contents)) throw new MarkdownParseError("frontmatter must be a mapping");
  for (const item of parsed.contents.items) {
    if (!isScalar(item.key) || typeof item.key.value !== "string") {
      throw new MarkdownParseError("frontmatter keys must be strings");
    }
  }
  return frontmatterValue(parsed.toJS({ mapAsMap: false })) as Readonly<Record<string, FrontmatterValue>>;
}

function frontmatter(lines: readonly SourceLine[]): Readonly<{ token: MarkdownToken; next: number }> | null {
  if (lines[0]?.text.trim() !== "---") return null;
  let closing = 1;
  while (closing < lines.length && lines[closing]!.text.trim() !== "---") closing += 1;
  if (closing >= lines.length) return null;
  const yaml = lines
    .slice(1, closing)
    .map((line) => line.text)
    .join("\n");
  const entries = parseFrontmatter(yaml);
  const selected = lines.slice(0, closing + 1);
  return {
    token: {
      type: "frontmatter",
      raw: selected.map((line) => line.raw).join(""),
      span: { start: selected[0]!.span.start, end: selected.at(-1)!.span.end },
      entries,
    },
    next: closing + 1,
  };
}

export function lexMarkdown(source: string): readonly MarkdownToken[] {
  const bomLength: 0 | 1 = source.startsWith("\uFEFF") ? 1 : 0;
  const lines = sourceLines(source, bomLength);
  const tokens: MarkdownToken[] = [];
  let index = 0;
  const metadata = frontmatter(lines);
  if (metadata !== null) {
    tokens.push(metadata.token);
    index = metadata.next;
  }
  let activeFence: FenceToken | undefined;
  for (; index < lines.length; index += 1) {
    const line = lines[index]!;
    const { raw, span, text } = line;
    const spaces = leadingSpaces(text);
    const fence = fenceToken(line, spaces, activeFence);
    if (fence !== null) {
      tokens.push(fence);
      activeFence = activeFence === undefined ? fence : undefined;
      continue;
    }
    if (activeFence === undefined) {
      const heading = spaces === 0 ? header(text) : null;
      if (heading !== null) {
        tokens.push({ type: "header", raw, span, ...heading });
        continue;
      }
      const list = listMarker(text, spaces);
      if (list !== null) {
        tokens.push({ type: "list_marker", raw, span, ...list, bodyStart: span.start + list.bodyStart });
        continue;
      }
      const quote = blockquote(text, spaces);
      if (quote !== null) {
        tokens.push({ type: "blockquote", raw, span, ...quote });
        continue;
      }
    }
    tokens.push({ type: "text", raw, span });
  }
  return tokens;
}
