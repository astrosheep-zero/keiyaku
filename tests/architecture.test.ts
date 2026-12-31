import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runArchitectureCheck } from "../scripts/check-architecture.js";

test("the repository respects architecture boundaries", () => {
  assert.equal(runArchitectureCheck(process.cwd()), 0);
});

const violations = [
  {
    name: "core cannot re-export a Git module",
    file: "src/core/edge.ts",
    source: 'export * from "../git/adapter.js";',
  },
  {
    name: "the Paseo plugin cannot import service internals",
    file: "plugins/paseo/plugin/views/edge.tsx",
    source: 'import "../../../../src/git/adapter.js";',
  },
  {
    name: "core cannot import filesystem capabilities",
    file: "src/core/edge.ts",
    source: 'import "node:fs/promises";',
  },
  {
    name: "the CLI cannot import a provider SDK",
    file: "src/cli/edge.ts",
    source: 'await import("@opencode/client");',
  },
  {
    name: "scripts cannot use a retired model name",
    file: "scripts/edge.mjs",
    source: "const fulfilled = true;",
  },
];

for (const { name, file, source } of violations) {
  test(name, (context) => {
    const root = mkdtempSync(join(tmpdir(), "keiyaku-architecture-"));
    context.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "src/git"), { recursive: true });
    writeFileSync(join(root, "src/git/adapter.ts"), "export {};\n");
    const candidate = join(root, file);
    mkdirSync(dirname(candidate), { recursive: true });
    writeFileSync(candidate, source);
    assert.equal(runArchitectureCheck(root), 1);
  });
}
