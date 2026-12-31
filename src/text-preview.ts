const GRAPHEMES = new Intl.Segmenter("und", { granularity: "grapheme" });
const PREVIEW_GRAPHEMES = 160;

function graphemeColumns(segment: string): number {
  return /^[ -~]$/u.test(segment) ? 1 : 2;
}

function previewEnd(text: string, budget: number, columns = false): number {
  for (const { segment, index } of GRAPHEMES.segment(text)) {
    if (segment === "\n") continue;
    // In a column budget, reserve room for a wide grapheme instead of splitting it.
    budget -= columns ? graphemeColumns(segment) : 1;
    if (budget < 0) return index;
  }
  return text.length;
}

export function fitsColumns(text: string, columns: number): boolean {
  return previewEnd(text, columns, true) === text.length;
}

/** Whitespace and wide graphemes offer breaks. Keep long words intact, even on overflow. */
export function wrapProse(text: string, maxColumns: number): string[] {
  const lines: string[] = [];
  for (const source of text.split(/\r?\n/u)) {
    let start = 0;
    let columns = 0;
    let boundary = 0;
    let before = 0;
    let inWord = false;
    let coordinate = false;
    for (const { segment, index } of GRAPHEMES.segment(source)) {
      const width = graphemeColumns(segment);
      const space = /^\s$/u.test(segment);
      if (index === 0 || /\s/u.test(source[index - 1]!)) coordinate = /^\S*[\\/]/u.test(source.slice(index));
      const word = !space && (coordinate || width === 1 || segment === "…");
      if (!inWord || !word) {
        boundary = index;
        before = columns;
      }
      inWord = word;
      columns += width;
      if (!space && columns > maxColumns && boundary > start) {
        const line = source.slice(start, boundary).trimEnd();
        if (!line) continue;
        lines.push(line);
        start = boundary;
        columns -= before;
      }
    }
    lines.push(source.slice(start).trimEnd());
  }
  return lines;
}

/** Fit an already bounded, single-line preview without cutting a grapheme. */
export function clipPreviewToColumns(text: string, columns: number): string {
  if (fitsColumns(text, columns)) return text;
  return `${text.slice(0, previewEnd(text, columns - 1, true)).trimEnd()}…`;
}

/** The content aperture is independent of prefixes and terminal width. */
export function previewLines(
  text: string,
  prefix: string,
  lineLimit = 3,
  alreadyClipped = false,
  graphemeLimit = PREVIEW_GRAPHEMES,
): string[] {
  const source = lineLimit === 1 ? [safeText(text).replace(/\s+/gu, " ").trim()] : text.split(/\r?\n/u, lineLimit + 1);
  const selected = source.slice(0, lineLimit).map(safeText).join("\n");
  const end = previewEnd(selected, graphemeLimit);
  const omitted = alreadyClipped || source.length > lineLimit || end < selected.length;
  return `${selected.slice(0, end)}${omitted ? "…" : ""}`.split("\n").map((line) => `${prefix}${line}`);
}

export function exactIndentedLines(text: string, indent: string): string[] {
  return text.split(/\r?\n/u).map((line) => (line === "" ? "" : `${indent}${safeText(line)}`));
}

const TERMINAL_CONTROLS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export function opaqueCoordinate(value: string): string {
  return value.search(TERMINAL_CONTROLS) < 0 ? value : quotedText(value);
}

export function quotedText(value: string): string {
  return JSON.stringify(value).replaceAll(TERMINAL_CONTROLS, (character) =>
    character
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}

export function safeText(value: string): string {
  return value.replaceAll(TERMINAL_CONTROLS, (character) =>
    // ZWJ and ZWNJ are legitimate joiners that carry a grapheme cluster's shape; they move no cursor.
    character === "\u200c" || character === "\u200d" ? character : /\s/u.test(character) ? " " : "�",
  );
}
