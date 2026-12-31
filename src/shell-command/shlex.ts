type WordMode = "shlex" | "literal" | "preview";
export type Connector = "&&" | "||" | ";" | "|" | "&" | "\n";
export type ShellPart = Readonly<{ words: string[]; start: number; end: number; after?: Connector }>;

type ShellWord = Readonly<{ value: string; end: number; dynamic: boolean }>;
const RESERVED = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "select",
  "while",
  "until",
  "do",
  "done",
  "case",
  "in",
  "esac",
  "function",
  "!",
]);
const NONLITERAL = /[<>(){}$`*?\[\]~^\u0000]/u;
const OPERATOR = /[&;|\n]/u;
const BLANK = /[ \t\r\n]/u;

function isDynamic(c: string, quote: string): boolean {
  return quote ? quote === '"' && /[$`]/u.test(c) : NONLITERAL.test(c);
}

function escapeWord(c: string, quote: string, next: string | undefined): boolean {
  return c === "\\" && quote !== "'" && (!quote || next === undefined || /["\\$`\n]/u.test(next));
}

/** Consume one shell word, retaining its source boundary for preview and launcher extraction. */
export function readShellWord(input: string, start: number, mode: WordMode = "shlex"): ShellWord | null {
  let value = "";
  let quote = "";
  let dynamic = false;
  let i = start;
  for (; i < input.length; i++) {
    const c = input[i]!;
    if (!quote && (BLANK.test(c) || (mode !== "shlex" && OPERATOR.test(c)))) break;
    if (c === quote) {
      quote = "";
      continue;
    }
    if (!quote && (c === "'" || c === '"')) {
      quote = c;
      continue;
    }
    const next = input[i + 1];
    if (escapeWord(c, quote, next)) {
      if (next === undefined) return mode === "preview" ? { value, end: i + 1, dynamic } : null;
      if (next !== "\n") value += next;
      i++;
      continue;
    }
    if (isDynamic(c, quote)) {
      if (mode === "literal") return null;
      dynamic = true;
    }
    value += c;
  }
  if (quote && mode !== "preview") return null;
  return { value, end: i, dynamic };
}

export function shlexSplit(input: string): string[] | null {
  const words: string[] = [];
  for (let i = 0; i < input.length; ) {
    if (BLANK.test(input[i]!)) {
      i++;
      continue;
    }
    if (input[i] === "#") {
      const next = input.indexOf("\n", i);
      i = next < 0 ? input.length : next + 1;
      continue;
    }
    if (input.startsWith("\\\n", i)) {
      i += 2;
      continue;
    }
    const word = readShellWord(input, i);
    if (!word) return null;
    words.push(word.value);
    i = word.end;
  }
  return words;
}

function quoteWord(word: string): string {
  // Match Codex's shlex display, including punctuation it conservatively quotes.
  if (word && !/[\s|&;<>()[\]{}$`'"\\*?#!~=%,^]/u.test(word)) return word;
  if (word.includes("'") && !/[$`!]/u.test(word)) return `"${word.replace(/["\\]/gu, "\\$&")}"`;
  return `'${word.replace(/'/gu, `'"'"'`)}'`;
}

export function shlexJoin(tokens: readonly string[]): string {
  if (tokens.some((token) => token.includes("\0"))) return "<command included NUL byte>";
  return tokens.map(quoteWord).join(" ");
}

function connectorAt(script: string, at: number): Connector | undefined {
  const pair = script.slice(at, at + 2);
  if (pair === "&&" || pair === "||") return pair;
  const c = script[at];
  return c === "&" || c === ";" || c === "|" || c === "\n" ? c : undefined;
}

function continues(after: Connector | undefined): boolean {
  return after === "&&" || after === "||" || after === "|";
}

function invalidConnector(after: Connector, words: string[], mode: "literal" | "preview"): boolean {
  return mode === "literal" && (after === "&" || (words.length === 0 && after !== "\n"));
}

/** The preview scan is only for locating text; only literal mode may produce semantic commands. */
export function scanShellScript(script: string, mode: "literal" | "preview"): ShellPart[] | null {
  const parts: ShellPart[] = [];
  let words: string[] = [];
  let start = 0;
  let end = 0;
  for (let i = 0; i < script.length; ) {
    const after = connectorAt(script, i);
    if (after) {
      if (invalidConnector(after, words, mode)) return null;
      if (words.length) parts.push({ words, start, end, after });
      words = [];
      i += after.length;
      continue;
    }
    const c = script[i]!;
    if (BLANK.test(c) || script.startsWith("\\\n", i)) {
      i += c === "\\" ? 2 : 1;
      continue;
    }
    if (c === "#") {
      const next = script.indexOf("\n", i);
      i = next < 0 ? script.length : next;
      continue;
    }
    const word = readShellWord(script, i, mode);
    if (!word || (mode === "literal" && words.length === 0 && RESERVED.has(script.slice(i, word.end)))) return null;
    if (!words.length) start = i;
    words.push(word.value);
    end = i = word.end;
  }
  if (words.length) parts.push({ words, start, end });
  else if (mode === "literal" && continues(parts.at(-1)?.after)) return null;
  return parts;
}

export function parseWordOnlyCommandsSequence(script: string): ShellPart[] | null {
  return scanShellScript(script, "literal");
}
