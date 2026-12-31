import { KeiyakuError } from "../errors.js";
import { parseToAST } from "../markdown/parse.js";
import { directChildren, normalizeTitle, rawSlice } from "../markdown/query.js";
import type { SectionNode } from "../markdown/types.js";

export function contractDocumentRefusal(message: string): never {
  throw new KeiyakuError("invalid-input", message, { code: "contract-document" });
}

export function decodeDocumentEnvelope(source: string) {
  let document: ReturnType<typeof parseToAST>;
  try {
    document = parseToAST(source);
  } catch (error) {
    contractDocumentRefusal(error instanceof Error ? error.message : String(error));
  }
  if (document.frontmatter !== undefined) contractDocumentRefusal("contract document may not contain frontmatter");
  const headings = directChildren(document, "section");
  const titles = headings.filter((section) => section.level === 1);
  if (titles.length !== 1) contractDocumentRefusal("contract document requires exactly one H1 title");
  const title = titles[0]!;
  if (title.children.some((node) => rawSlice(document, node.span).trim() !== "")) {
    contractDocumentRefusal("contract title may not contain content before the first H2 section");
  }
  if (document.children.some((node) => node.type !== "section" && rawSlice(document, node.span).trim() !== "")) {
    contractDocumentRefusal("contract document contains content outside an H1 or H2 section");
  }
  const sections = new Map<string, SectionNode>();
  for (const section of headings) {
    if (section.level !== 2) continue;
    const name = normalizeTitle(section.title);
    if (sections.has(name)) contractDocumentRefusal(`duplicate contract section '${section.title}'`);
    sections.set(name, section);
  }
  return { document, title, sections };
}
