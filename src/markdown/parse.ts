import { lexMarkdown } from "./lex.js";
import type {
  DocumentNode,
  ListMarkerToken,
  MarkdownBlockNode,
  MarkdownToken,
  SectionNode,
  SourceSpan,
  TextNode,
} from "./types.js";

type Token<Type extends MarkdownToken["type"]> = Extract<MarkdownToken, { type: Type }>;

function withoutTrailingLineEnding(value: string): string {
  return value.endsWith("\r\n") ? value.slice(0, -2) : value.endsWith("\n") ? value.slice(0, -1) : value;
}

class Parser {
  private index = 0;
  private itemIndent = -1;
  private readonly tokens: readonly MarkdownToken[];

  constructor(private readonly source: string) {
    this.tokens = lexMarkdown(source);
  }

  parseDocument(): DocumentNode {
    const token = this.tokens[0];
    const frontmatter = token?.type === "frontmatter";
    if (frontmatter) this.index++;
    return {
      type: "document",
      source: this.source,
      span: { start: 0, end: this.source.length },
      bomLength: this.source.startsWith("\uFEFF") ? 1 : 0,
      ...(frontmatter ? { frontmatter: { type: "frontmatter", span: token.span, entries: token.entries } } : {}),
      children: this.parseBlocks(),
    };
  }

  private peek(): MarkdownToken | undefined {
    const token = this.tokens[this.index];
    if (this.itemIndent < 0) return token;
    if (token?.type === "header") return undefined;
    if ((token?.type === "fence" || token?.type === "list_marker") && token.indent <= this.itemIndent) {
      return undefined;
    }
    return token;
  }

  private blockKind(token: MarkdownToken): MarkdownToken["type"] | "section" {
    if (token.type === "list_marker" && this.itemIndent < 0 && token.indent > 3) return "text";
    if (token.type === "header" && (token.level === 1 || token.level === 2)) return "section";
    return token.type;
  }

  private parseBlocks(inSection = false, itemBody?: SourceSpan): readonly MarkdownBlockNode[] {
    const blocks: MarkdownBlockNode[] = itemBody === undefined ? [] : [this.parseText(itemBody)];
    for (let token = this.peek(); token !== undefined; token = this.peek()) {
      const kind = this.blockKind(token);
      if (inSection && kind === "section") break;
      this.index++;
      if (token.type === "header") {
        blocks.push(
          token.level === 1 || token.level === 2
            ? this.parseSection(token, token.level)
            : { type: "heading", span: token.span, level: token.level, text: token.text },
        );
      } else if (token.type === "fence") blocks.push(this.parseCodeBlock(token));
      else if (token.type === "list_marker" && kind === "list_marker") blocks.push(this.parseList(token));
      else if (token.type === "blockquote") blocks.push(this.parseBlockquote(token));
      else blocks.push(this.parseText(token.span));
    }
    return blocks;
  }

  private parseSection(header: Token<"header">, level: SectionNode["level"]): SectionNode {
    const children = this.parseBlocks(true);
    return {
      type: "section",
      level,
      title: header.text,
      contentStart: header.span.end,
      span: { start: header.span.start, end: children.at(-1)?.span.end ?? header.span.end },
      children,
    };
  }

  private parseCodeBlock(opener: Token<"fence">): MarkdownBlockNode {
    const lines = [withoutTrailingLineEnding(opener.raw)];
    let end = opener.span.end;
    let closed = false;
    for (let token = this.peek(); token !== undefined; token = this.peek()) {
      this.index++;
      lines.push(withoutTrailingLineEnding(token.raw));
      end = token.span.end;
      if (
        token.type === "fence" &&
        token.closing &&
        token.delimiter === opener.delimiter &&
        token.length >= opener.length
      ) {
        closed = true;
        break;
      }
    }
    return {
      type: "code_block",
      span: { start: opener.span.start, end },
      delimiter: opener.delimiter,
      fenceLength: opener.length,
      info: opener.info,
      closed,
      lines,
    };
  }

  private parseBlockquote(first: Token<"blockquote">): MarkdownBlockNode {
    const lines = [first.body];
    let end = first.span.end;
    for (let token = this.peek(); token?.type === "blockquote"; token = this.peek()) {
      this.index++;
      lines.push(token.body);
      end = token.span.end;
    }
    return {
      type: "blockquote",
      span: { start: first.span.start, end },
      marker: first.marker,
      lines,
      value: lines.join("\n"),
    };
  }

  private parseList(first: ListMarkerToken): MarkdownBlockNode {
    const { indent, ordered } = first;
    // Nested item boundaries are stricter than their parents, so only the current indent is needed.
    const parentIndent = this.itemIndent;
    const items = [];
    let marker = first;
    while (true) {
      this.itemIndent = indent;
      const children = this.parseBlocks(false, { start: marker.bodyStart, end: marker.span.end });
      items.push({
        type: "list_item" as const,
        span: { start: marker.span.start, end: children.at(-1)!.span.end },
        marker: marker.marker,
        indent,
        children,
      });
      this.itemIndent = parentIndent;
      const next = this.peek();
      if (next?.type !== "list_marker" || next.indent !== indent || next.ordered !== ordered) break;
      this.index++;
      marker = next;
    }
    return { type: "list", span: { start: first.span.start, end: items.at(-1)!.span.end }, ordered, indent, items };
  }

  private parseText(first: SourceSpan): TextNode {
    let end = first.end;
    for (let token = this.peek(); token !== undefined && this.blockKind(token) === "text"; token = this.peek()) {
      this.index++;
      end = token.span.end;
    }
    const raw = this.source.slice(first.start, end);
    return {
      type: "text",
      span: { start: first.start, end },
      lines: raw.split(/\r?\n/),
      value: withoutTrailingLineEnding(raw),
    };
  }
}

export function parseToAST(source: string): DocumentNode {
  return new Parser(source).parseDocument();
}
