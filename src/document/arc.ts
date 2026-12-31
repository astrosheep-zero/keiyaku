import { KeiyakuError } from "../errors.js";
import { parseToAST } from "../markdown/parse.js";
import { directChildren } from "../markdown/query.js";

const ARC_SHAPE =
  "arc document requires exactly one nonblank H1 chapter name (# <name>) followed by a freeform Markdown body (which may be empty)";

export function decodeArcDocument(source: string): Readonly<{ title: string; body: string }> {
  let document: ReturnType<typeof parseToAST>;
  try {
    document = parseToAST(source);
  } catch {
    throw new KeiyakuError("invalid-input", ARC_SHAPE);
  }
  const titles = directChildren(document, "section").filter((section) => section.level === 1);
  const title = titles[0];
  if (
    document.frontmatter !== undefined ||
    titles.length !== 1 ||
    title === undefined ||
    source.slice(0, title.span.start).trim().length !== 0
  ) {
    throw new KeiyakuError("invalid-input", ARC_SHAPE);
  }
  return { title: title.title, body: source.slice(title.contentStart) };
}
