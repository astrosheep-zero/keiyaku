// Lexical boundaries for invocation discovery. Unlike the semantic preview lexer,
// this preserves dynamic words and skips their internals instead of rejecting siblings.
export type WordPiece = Readonly<{ kind: "text" | "variable" | "dynamic"; value: string; name?: string }>;
export type InvocationWord = Readonly<{ pieces: readonly WordPiece[]; assignment?: string }>;
type Document = { delimiter: string; stripTabs: boolean; text?: string };
export type Input =
  | { kind: "path" | "string"; word: InvocationWord }
  | { kind: "document"; document: Document }
  | { kind: "opaque" };
export type Statement = { kind: "command"; words: InvocationWord[]; input?: Input };
export type Syntax = Statement | { kind: "(" | ")" | "{" | "}" };

type Cursor = { source: string; at: number; powershell?: boolean };
const ASSIGNMENT = /^([a-zA-Z_]\w*)=/u;
const SPACE = /[ \t\r]/u;
const BOUNDARY = /[ \t\r\n;&|()<>]/u;

function expansionOpening(source: string, at: number): string | undefined {
  const opener = source.slice(at, at + 2);
  if (opener === "$(" || opener === "<(" || opener === ">(") return ")";
  return opener === "${" ? "}" : undefined;
}

function quoted(c: string): boolean {
  return c === "'" || c === '"' || c === "`";
}

function nestedClosing(source: string, at: number, frame: string): string | undefined {
  const c = source[at]!;
  if (frame === '"') return c === "`" ? c : c === "$" ? expansionOpening(source, at) : undefined;
  if (quoted(c)) return c;
  if (frame === ")" && c === "(") return ")";
  return expansionOpening(source, at);
}

function commentEnd(source: string, at: number): number {
  const end = source.indexOf("\n", at);
  return end < 0 ? source.length : end;
}

function matchingEnd(source: string, start: number, closing: string): number {
  const frames = [closing];
  for (let i = start; i < source.length; i++) {
    const frame = frames.at(-1)!;
    const c = source[i]!;
    if (c === frame) {
      frames.pop();
      if (!frames.length) return i + 1;
      continue;
    }
    if (frame === "'") continue;
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "#" && frame === ")" && BOUNDARY.test(source[i - 1] ?? "")) {
      i = commentEnd(source, i);
      continue;
    }
    const nested = nestedClosing(source, i, frame);
    if (nested) {
      frames.push(nested);
      if (nested !== c && c !== "(") i++;
    }
  }
  return source.length;
}

function takeExpansion(cursor: Cursor, quote: string): WordPiece | undefined {
  const { source, at } = cursor;
  const c = source[at]!;
  if (quote === "'") return undefined;
  const next = source[at + 1] ?? "";
  const opening = c === "$" || !quote ? expansionOpening(source, at) : undefined;
  const closing = opening ?? (c === "`" ? c : c === "$" && !quote && quoted(next) ? next : undefined);
  if (closing) {
    cursor.at = matchingEnd(source, at + (c === "`" ? 1 : 2), closing);
    const value = source.slice(at, cursor.at);
    const name = /^\$\{([a-zA-Z_]\w*)\}$/u.exec(value)?.[1];
    return name ? { kind: "variable", value, name } : { kind: "dynamic", value };
  }
  if (c !== "$") return undefined;
  const match = /^\$(?:([a-zA-Z_]\w*)|[\d!@#?*$-])/u.exec(source.slice(at));
  if (!match) return undefined;
  const [value, name] = match;
  cursor.at += value.length;
  return name ? { kind: "variable", value, name } : { kind: "dynamic", value };
}

export function literalWord(value: string): InvocationWord {
  const assignment = ASSIGNMENT.exec(value)?.[1];
  return { pieces: [{ kind: "text", value }], ...(assignment ? { assignment } : {}) };
}

function takeEscape(cursor: Cursor, quote: string): string | undefined {
  const { source, at, powershell } = cursor;
  const c = source[at];
  const next = source[at + 1];
  if (next === undefined || quote === "'") return undefined;
  if (powershell ? c !== "`" : c !== "\\" || (quote && !/["\\$`\n]/u.test(next))) return undefined;
  cursor.at++;
  return next === "\n" ? "" : next;
}

function isDynamicChar(c: string, quote: string, delimiter: boolean): boolean {
  return !quote && !delimiter && /[*?\[\]{}~]/u.test(c);
}

function wordEnd(cursor: Cursor, c: string, quote: string): boolean {
  return !quote && BOUNDARY.test(c) && !/^[<>]\($/u.test(cursor.source.slice(cursor.at, cursor.at + 2));
}

function addText(pieces: WordPiece[], value: string): void {
  if (value) pieces.push({ kind: "text", value });
}

function wordMetadata(pieces: WordPiece[], quote: string, raw: string): InvocationWord {
  if (quote) pieces.push({ kind: "dynamic", value: "" });
  const assignment = ASSIGNMENT.exec(raw)?.[1];
  return { pieces, ...(assignment ? { assignment } : {}) };
}

function takeWord(cursor: Cursor, delimiter = false): InvocationWord | undefined {
  const { source, at: start } = cursor;
  const pieces: WordPiece[] = [];
  let quote = "";
  let text = "";
  for (; cursor.at < source.length; cursor.at++) {
    const c = source[cursor.at]!;
    if (wordEnd(cursor, c, quote)) break;
    const escaped = takeEscape(cursor, quote);
    if (escaped !== undefined) {
      text += escaped;
      continue;
    }
    const piece = delimiter ? undefined : takeExpansion(cursor, quote);
    if (piece || isDynamicChar(c, quote, delimiter)) {
      addText(pieces, text);
      pieces.push(piece ?? { kind: "dynamic", value: c });
      text = "";
      if (piece) cursor.at--;
    } else if (c === quote) quote = "";
    else if (!quote && (c === "'" || c === '"')) quote = c;
    else text += c;
  }
  if (cursor.at === start) return undefined;
  addText(pieces, text);
  return wordMetadata(pieces, quote, source.slice(start, cursor.at));
}

const REDIRECT = /(?:(\d*)(<<<|<<-|<<|>>|<>|<&|>&|>\||[<>])|(&>>?))/uy;

function skipSpace(cursor: Cursor): void {
  while (SPACE.test(cursor.source[cursor.at] ?? "")) cursor.at++;
}

function takeRedirect(cursor: Cursor, statement: Statement, documents: Document[]): boolean {
  const { source, at } = cursor;
  if (source.startsWith("<(", at) || source.startsWith(">(", at)) return false;
  REDIRECT.lastIndex = at;
  const match = REDIRECT.exec(source);
  if (!match) return false;
  const [spelling, fd, operator] = match;
  cursor.at += spelling.length;
  skipSpace(cursor);
  const hereDoc = operator === "<<" || operator === "<<-";
  const word = takeWord(cursor, hereDoc);
  const stdin = (fd === "" || /^0+$/u.test(fd ?? "")) && operator?.startsWith("<");
  if (hereDoc && word) {
    const document = { delimiter: word.pieces.map((piece) => piece.value).join(""), stripTabs: operator === "<<-" };
    documents.push(document);
    if (stdin) statement.input = { kind: "document", document };
  } else if (stdin) {
    if (word && (operator === "<" || operator === "<<<"))
      statement.input = { kind: operator === "<" ? "path" : "string", word };
    else statement.input = { kind: "opaque" };
  }
  return true;
}

function readDocument(cursor: Cursor, document: Document): void {
  const { source } = cursor;
  const lines: string[] = [];
  while (cursor.at < source.length) {
    const end = commentEnd(source, cursor.at);
    const line = source.slice(cursor.at, end);
    cursor.at = end < source.length ? end + 1 : end;
    const content = document.stripTabs ? line.replace(/^\t+/u, "") : line;
    if (content.replace(/\r$/u, "") === document.delimiter) {
      document.text = lines.join("");
      return;
    }
    lines.push(`${content}${end < source.length ? "\n" : ""}`);
  }
}

function groupAt(cursor: Cursor, statement: Statement): "(" | ")" | "{" | "}" | undefined {
  const c = cursor.source[cursor.at];
  if (c === "(" || c === ")") return c;
  if (statement.words.length || (c !== "{" && c !== "}")) return undefined;
  const next = cursor.source[cursor.at + 1];
  return next === undefined || BOUNDARY.test(next) ? c : undefined;
}

function newStatement(): Statement {
  return { kind: "command", words: [] };
}

export function scanInvocationSyntax(source: string, powershell = false): Syntax[] {
  const cursor = { source, at: 0, powershell };
  const syntax: Syntax[] = [];
  const documents: Document[] = [];
  let statement = newStatement();
  while (cursor.at < source.length) {
    const c = source[cursor.at]!;
    if (SPACE.test(c) || source.startsWith("\\\n", cursor.at)) {
      cursor.at += c === "\\" ? 2 : 1;
      continue;
    }
    if (c === "#") {
      cursor.at = commentEnd(source, cursor.at);
      continue;
    }
    if (takeRedirect(cursor, statement, documents)) continue;
    const group = groupAt(cursor, statement);
    if (group || /[\n;&|]/u.test(c)) {
      if (statement.words.length) syntax.push(statement);
      statement = newStatement();
      cursor.at++;
      if (group) syntax.push({ kind: group });
      if (c === "\n") for (const document of documents.splice(0)) readDocument(cursor, document);
      continue;
    }
    const word = takeWord(cursor);
    if (word) statement.words.push(word);
    else cursor.at++;
  }
  if (statement.words.length) syntax.push(statement);
  return syntax;
}
