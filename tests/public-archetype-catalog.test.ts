import { isKeiyakuError } from "../src/errors.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { Akumas, KeiyakuError, World, type AkumaNameCatalog, type AkumaNameCatalogInput } from "../src/index.js";
import type { AkumaNameCatalogRow } from "../src/akuma/index.js";
import { cliJson } from "./support/cli-fixtures.js";

/**
 * A root-only consumer of the public akumaName catalogue: this file reaches the
 * owner listing and its native error through the package root alone, exactly as
 * an external caller would, and the CLI is checked against that same value.
 */
const root = mkdtempSync(join(tmpdir(), "keiyaku-public-archetypes-root-"));
const home = mkdtempSync(join(tmpdir(), "keiyaku-public-archetypes-home-"));
const both: AkumaNameCatalogInput = { cwd: root, home };
after(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function seed(files: Readonly<{ root?: Readonly<Record<string, string>>; home?: Readonly<Record<string, string>> }>) {
  rmSync(join(root, ".keiyaku"), { recursive: true, force: true });
  rmSync(join(home, "akumas"), { recursive: true, force: true });
  for (const [directory, entries] of [
    [join(root, ".keiyaku", "akumas"), files.root ?? {}],
    [join(home, "akumas"), files.home ?? {}],
  ] as const) {
    if (Object.keys(entries).length === 0) continue;
    mkdirSync(directory, { recursive: true });
    for (const [name, markdown] of Object.entries(entries)) writeFileSync(join(directory, `${name}.md`), markdown);
  }
}

async function refusal(input: AkumaNameCatalogInput): Promise<KeiyakuError> {
  try {
    await Akumas.akumaNames(input);
  } catch (error) {
    assert.ok(isKeiyakuError(error, "akuma-name"));
    return error;
  }
  assert.fail("expected akumaName refusal");
}

test("a root-only caller lists the same callable definitions the CLI shows", async () => {
  seed({
    root: {
      "project-only": "---\nprovider: claude\n---\nProject only.\n",
      shared: "---\nprovider: claude\ndescription: Project\n---\nProject body.\n",
    },
    home: {
      "home-only": "---\nprovider: claude\n---\nHome only.\n",
      shared: "---\nprovider: claude\ndescription: Home\n---\nHome body.\n",
      secret: "---\nprovider: claude\nhidden: true\n---\nHidden.\n",
      child: "---\nbase: secret\n---\nChild of a hidden base.\n",
    },
  });

  const input: AkumaNameCatalogInput = both;
  const catalog: AkumaNameCatalog = await Akumas.akumaNames(input);
  const akumas = Akumas.of(await World.at(root));
  assert.deepEqual(await akumas.akumaNames({ home }), catalog);
  await assert.rejects(akumas.akumaNames({ cwd: home } as never), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError);
    assert.equal(error.category, "invalid-input");
    assert.equal(error.message, "Akumas.akumaNames input has unknown field: cwd");
    return true;
  });
  const rows: readonly AkumaNameCatalogRow[] = catalog.rows ?? [];
  assert.deepEqual(rows, [
    { name: "child" },
    { name: "home-only" },
    { name: "project-only" },
    { name: "shared", description: "Project" },
  ]);
  assert.deepEqual(await Akumas.akumaNames({ ...both, limit: 2 }), {
    kind: "akuma-name-catalogue",
    rows: [{ name: "child" }, { name: "home-only" }],
    more: true,
  });

  // Omitted project keeps no project scope: the shared name falls back to Home.
  assert.deepEqual(await Akumas.akumaNames({ home }), {
    kind: "akuma-name-catalogue",
    rows: [{ name: "child" }, { name: "home-only" }, { name: "shared", description: "Home" }],
  });

  const bounded = await akumas.akumaNames({ home, limit: 1 });
  assert.deepEqual(bounded, { kind: "akuma-name-catalogue", rows: [{ name: "child" }], more: true });
  const cli = await cliJson<AkumaNameCatalog>(["-C", root, "ls", "names"], { environment: { KEIYAKU_HOME: home } });
  assert.deepEqual(cli.value, catalog);
});

test("the native akumaName error keeps its code, reason and searched paths", async () => {
  seed({ root: { broken: '---\nprovider: claude\nhidden: "true"\n---\n' } });
  const error = await refusal(both);
  assert.ok(error instanceof Error);
  assert.equal(error.name, "KeiyakuError");
  assert.equal(error.code, "akuma-name");
  assert.equal(error.akumaName, "broken");
  assert.deepEqual(error.searched, [join(root, ".keiyaku", "akumas", "broken.md")]);
  assert.ok(Object.isFrozen(error.searched));
  assert.equal(Reflect.set(error, "searched", []), false);
  assert.equal(error.category, "internal");
  assert.equal(error.absent, false);
  assert.match(error.reason!, /hidden .*boolean/u);
  assert.match(error.message, /`broken` is invalid/u);
  assert.ok(error.cause instanceof Error);
});

test("catalogue follows the source of each definition and reads shadowed Home files only as bases", async () => {
  seed({
    root: {
      child: "---\nbase: bridge\n---\n",
      shared: "---\nprovider: claude\nmodel: project-model\n---\n",
      direct: "---\nbase: shared\n---\n",
      unused: "---\nprovider: claude\n---\n",
    },
    home: {
      bridge: "---\nbase: shared\nhidden: true\n---\n",
      shared: "---\nprovider: claude\nmodel: home-model\n---\n",
      unused: "bad shadowed Markdown",
    },
  });
  assert.deepEqual((await Akumas.akumaNames(both)).rows, [
    { name: "child", model: "home-model" },
    { name: "direct", model: "project-model" },
    { name: "shared", model: "project-model" },
    { name: "unused" },
  ]);

  const shared = join(home, "akumas", "shared.md");
  writeFileSync(shared, "---\nprovider: claude\nname: ignored\n---\n");
  const error = await refusal(both);
  assert.equal(error.akumaName, "shared");
  assert.deepEqual(error.searched, [shared]);
  assert.match(error.reason!, /unknown field: name.*base chain: bridge -> shared/u);
});

test("a resolved catalogue base cannot hide a cross-scope repeated name", async () => {
  seed({
    root: { last: "---\nbase: bridge\n---\n" },
    home: {
      bridge: "---\nbase: last\n---\n",
      last: "---\nprovider: claude\n---\n",
    },
  });
  const error = await refusal(both);
  assert.equal(error.akumaName, "last");
  assert.deepEqual(error.searched, [join(home, "akumas", "last.md")]);
  assert.match(error.reason!, /cyclic base reference.*last -> bridge -> last/u);
});

test("catalogue refuses the first invalid name by UTF-8 bytes, even hidden beyond the limit", async () => {
  seed({
    home: {
      "\u00e9": "---\nprovider: false\n---\n",
      z: "---\nhidden: true\nprovider: claude\nprovider: pi\n---\n",
      a: "---\nprovider: claude\n---\n",
    },
  });
  const error = await refusal({ ...both, limit: 1 });
  assert.equal(error.akumaName, "z");
  assert.deepEqual(error.searched, [join(home, "akumas", "z.md")]);
  assert.match(error.reason!, /keys must be unique/u);
  assert.ok(error.cause instanceof Error);
});
