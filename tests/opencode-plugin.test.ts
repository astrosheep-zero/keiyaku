import assert from "node:assert/strict";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

type SkillEntry = {
  id: string;
  name: string;
  description?: string;
  path: string;
  content: string;
};

type SkillEditor = {
  get(id: string): SkillEntry | undefined;
  add(skill: SkillEntry): void;
};

type OpenCodePluginModule = {
  default: {
    id: string;
    setup(ctx: { skill: { transform(callback: (editor: SkillEditor) => void): Promise<void> } }): Promise<void>;
  };
};

const repoRoot = resolve(import.meta.dirname, import.meta.url.endsWith(".js") ? "../.." : "..");

function createSkillHost(override: SkillEntry) {
  const skills = new Map([[override.id, override]]);
  return {
    skills,
    ctx: {
      skill: {
        async transform(callback: (editor: SkillEditor) => void) {
          callback({
            get: (id) => skills.get(id),
            add: (skill) => {
              skills.set(skill.id, skill);
            },
          });
        },
      },
    },
  };
}

test("OpenCode v2 plugin registers bundled and frontmatter skills without clobbering entries", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "keiyaku-opencode-plugin-"));
  try {
    copyFileSync(join(repoRoot, "plugins", "opencode", "index.js"), join(tempDir, "index.js"));
    cpSync(join(repoRoot, "skills"), join(tempDir, "skills"), { recursive: true });
    const plugin = ((await import(pathToFileURL(join(tempDir, "index.js")).href)) as OpenCodePluginModule).default;
    assert.equal(plugin.id, "keiyaku");

    const overrides = { id: "keiyaku", name: "keiyaku", description: "User override", path: "/override/SKILL.md", content: "# Override\n" };
    const fixtures = [
      ["quoted", '\uFEFF---\r\nname: "custom-quoted"\r\ndescription: "Keep: \\"quotes\\" intact"\r\n---\r\n\r\nBody one\r\n', "custom-quoted", 'Keep: "quotes" intact', "Body one\n"],
      ["literal", "---\nname: literal-skill\ndescription: |-\n  Line one\n  Line two\n---\nBody two\n", "literal-skill", "Line one\nLine two", "Body two\n"],
      ["plain", "# No frontmatter\n", "plain", undefined, "# No frontmatter\n"],
    ] as const;
    for (const [directory, source] of fixtures) {
      const fixture = join(tempDir, "skills", directory);
      mkdirSync(fixture);
      writeFileSync(join(fixture, "SKILL.md"), source);
    }
    const host = createSkillHost(overrides);
    await plugin.setup(host.ctx);
    assert.deepEqual([...host.skills.keys()].sort(), [
      "custom-quoted", "keiyaku", "keiyaku-akuma", "keiyaku-babysit", "keiyaku-bind", "keiyaku-debt",
      "keiyaku-workflow", "literal-skill", "plain",
    ]);
    assert.equal(host.skills.get("keiyaku"), overrides);

    const akuma = host.skills.get("keiyaku-akuma");
    assert.ok(akuma);
    assert.equal(akuma.name, "keiyaku-akuma");
    assert.match(akuma.description ?? "", /^Use when the work involves `Akuma` or `Aku`/u);
    assert.equal(akuma.path, join(realpathSync(tempDir), "skills", "keiyaku-akuma", "SKILL.md"));
    assert.match(akuma.content, /^# Keiyaku Akuma\n/u);
    for (const [, , name, description, content] of fixtures) {
      const skill = host.skills.get(name);
      assert.ok(skill);
      assert.deepEqual({ name: skill.name, description: skill.description, content: skill.content }, { name, description, content });
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
