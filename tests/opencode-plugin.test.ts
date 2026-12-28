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

type OpenCodePluginModule = {
  default: {
    id: string;
    setup(ctx: {
      skill: {
        transform(
          callback: (editor: {
            get(id: string): SkillEntry | undefined;
            add(skill: SkillEntry): void;
          }) => void,
        ): Promise<void>;
      };
    }): Promise<void>;
  };
};

const repoRoot = resolve(import.meta.dirname, import.meta.url.endsWith(".js") ? "../.." : "..");

function createSkillHost(initial: readonly SkillEntry[] = []) {
  const skills = new Map(initial.map((entry) => [entry.id, entry]));
  return {
    skills,
    ctx: {
      skill: {
        async transform(
          callback: (editor: {
            get(id: string): SkillEntry | undefined;
            add(skill: SkillEntry): void;
          }) => void,
        ) {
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

test("OpenCode v2 plugin registers all bundled Keiyaku skills without clobbering existing entries", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "keiyaku-opencode-plugin-"));
  try {
    copyFileSync(join(repoRoot, "plugins", "opencode", "index.js"), join(tempDir, "index.js"));
    cpSync(join(repoRoot, "skills"), join(tempDir, "skills"), { recursive: true });

    const plugin = ((await import(pathToFileURL(join(tempDir, "index.js")).href)) as OpenCodePluginModule).default;
    assert.equal(plugin.id, "keiyaku");

    const host = createSkillHost([
      {
        id: "keiyaku",
        name: "keiyaku",
        description: "User override",
        path: "/override/SKILL.md",
        content: "# Override\n",
      },
    ]);
    await plugin.setup(host.ctx);

    assert.deepEqual(
      [...host.skills.keys()].sort(),
      ["keiyaku", "keiyaku-akuma", "keiyaku-babysit", "keiyaku-bind", "keiyaku-debt", "keiyaku-workflow"],
    );
    assert.equal(host.skills.get("keiyaku")?.description, "User override");

    const akuma = host.skills.get("keiyaku-akuma");
    assert.ok(akuma);
    assert.equal(akuma.name, "keiyaku-akuma");
    assert.equal(
      akuma.description,
      "Use when the work involves `Akuma` or `Aku`, or when you want other hands on it: delegating a job, or fanning out research, checks, or other parallel work.",
    );
    assert.equal(akuma.path, join(realpathSync(tempDir), "skills", "keiyaku-akuma", "SKILL.md"));
    assert.match(akuma.content, /^# Keiyaku Akuma\n/u);
    assert.equal(akuma.content.startsWith("---"), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("OpenCode v2 plugin parses single-line, quoted, literal, folded, and frontmatter-free skills", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "keiyaku-opencode-frontmatter-"));
  try {
    copyFileSync(join(repoRoot, "plugins", "opencode", "index.js"), join(tempDir, "index.js"));
    mkdirSync(join(tempDir, "skills", "quoted"), { recursive: true });
    mkdirSync(join(tempDir, "skills", "literal"), { recursive: true });
    mkdirSync(join(tempDir, "skills", "plain"), { recursive: true });

    writeFileSync(
      join(tempDir, "skills", "quoted", "SKILL.md"),
      '\uFEFF---\r\nname: "custom-quoted"\r\ndescription: "Keep: \\"quotes\\" intact"\r\n---\r\n\r\nBody one\r\n',
    );
    writeFileSync(
      join(tempDir, "skills", "literal", "SKILL.md"),
      "---\nname: literal-skill\ndescription: |-\n  Line one\n  Line two\n---\nBody two\n",
    );
    writeFileSync(join(tempDir, "skills", "plain", "SKILL.md"), "# No frontmatter\n");

    const plugin = ((await import(pathToFileURL(join(tempDir, "index.js")).href)) as OpenCodePluginModule).default;
    const host = createSkillHost();
    await plugin.setup(host.ctx);

    assert.equal(host.skills.get("custom-quoted")?.description, 'Keep: "quotes" intact');
    assert.equal(host.skills.get("custom-quoted")?.content, "Body one\n");
    assert.equal(host.skills.get("literal-skill")?.description, "Line one\nLine two");
    assert.equal(host.skills.get("literal-skill")?.content, "Body two\n");
    assert.equal(host.skills.get("plain")?.name, "plain");
    assert.equal(host.skills.get("plain")?.description, undefined);
    assert.equal(host.skills.get("plain")?.content, "# No frontmatter\n");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
