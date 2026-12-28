import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

function unquote(value) {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\])/gu, "$1");
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/gu, "'");
  }
  return value;
}

function foldBlockLines(lines, style) {
  const nonEmptyIndents = lines
    .filter((line) => line.trim().length > 0)
    .map((line) => line.match(/^[ \t]*/u)?.[0].length ?? 0);
  const indent = nonEmptyIndents.length > 0 ? Math.min(...nonEmptyIndents) : 0;
  const dedented = lines.map((line) => (line.trim().length === 0 ? "" : line.slice(indent)));
  if (style === "|") return dedented.join("\n").trim();

  const paragraphs = [];
  let current = [];
  for (const line of dedented) {
    if (line.length === 0) {
      if (current.length > 0) {
        paragraphs.push(current.join(" "));
        current = [];
      }
    } else {
      current.push(line.trim());
    }
  }
  if (current.length > 0) paragraphs.push(current.join(" "));
  return paragraphs.join("\n").trim();
}

function parseFrontmatter(source) {
  const normalized = source.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  if (!normalized.startsWith("---\n")) return { metadata: {}, content: normalized.trimStart() };

  const lines = normalized.split("\n");
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---" || lines[index] === "...") {
      end = index;
      break;
    }
  }
  if (end === -1) return { metadata: {}, content: normalized.trimStart() };

  const metadata = {};
  for (let index = 1; index < end; ) {
    const match = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/u.exec(lines[index]);
    if (!match) {
      index += 1;
      continue;
    }
    const key = match[1];
    const raw = match[2].trim();
    if (/^[>|][+-]?$/u.test(raw)) {
      const style = raw[0];
      const block = [];
      index += 1;
      while (index < end && (lines[index].length === 0 || /^[ \t]/u.test(lines[index]))) {
        block.push(lines[index]);
        index += 1;
      }
      metadata[key] = foldBlockLines(block, style);
    } else {
      metadata[key] = unquote(raw);
      index += 1;
    }
  }

  return {
    metadata,
    content: lines.slice(end + 1).join("\n").trimStart(),
  };
}

async function loadSkills() {
  const skillsRoot = new URL("./skills/", import.meta.url);
  const entries = (await readdir(skillsRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  return Promise.all(
    entries.map(async (entry) => {
      const skillUrl = new URL(`./${entry.name}/SKILL.md`, skillsRoot);
      const { metadata, content } = parseFrontmatter(await readFile(skillUrl, "utf8"));
      const id = metadata.name || entry.name;
      return {
        id,
        name: id,
        ...(metadata.description ? { description: metadata.description } : {}),
        path: fileURLToPath(skillUrl),
        content,
      };
    }),
  );
}

export default {
  id: "keiyaku",
  async setup(ctx) {
    const skills = await loadSkills();
    await ctx.skill.transform((editor) => {
      for (const skill of skills) {
        if (!editor.get(skill.id)) editor.add(skill);
      }
    });
  },
};
