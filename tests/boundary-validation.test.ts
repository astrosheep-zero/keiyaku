import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Akumas, Debts, Keis, KeiyakuError, Repo, World, type DebtId } from "../src/index.js";
import { debtAuthorityFile } from "./support/debt.js";
import { withGitShim } from "./support/git.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";

test("malformed product inputs refuse before Git or Debt authority is read", async () => {
  const raw = repositoryWithMain();
  const marker = join(raw.path, ".git", "unexpected-validation-read");
  const world = await World.at(raw.path);
  const debtPath = join(world, ".keiyaku", "debts");
  mkdirSync(debtPath, { recursive: true });
  writeFileSync(debtAuthorityFile(world, "debt/bad" as DebtId), "not Debt authority\n");
  const debts = Debts.of(world);
  await assert.rejects(debts.list(), { code: "debt-authority-corruption" });
  const akumas = Akumas.of(world);
  await withGitShim([
    'if [ -f "$ARMED" ]; then touch "$OBSERVED"; exit 99; fi',
    'exec "$KEIYAKU_REAL_GIT" "$@"',
  ].join("\n"), { ARMED: `${marker}.armed`, OBSERVED: marker }, async (gitPath) => {
    const repo = await Repo.at(raw.path, { gitPath });
    const keis = Keis.of(repo);
    const { kei } = accepted(await keis.bind({ terms: document(), gates: ["reviewed"] }));
    writeFileSync(`${marker}.armed`, "");
    for (const [run, diagnostic] of [
      [() => Keis.of(null as never), /Repo/u],
      [() => Keis.of(repo, { actor: "operator" } as never), /unknown field: actor/u],
      [() => Akumas.of(null as never), /World/u],
      [() => keis.kei({ repo, id: kei.id } as never), /contract ID must be a string/u],
      [() => keis.kei("bad" as never), /contract ID must be kei\//u],
      [() => keis.list(null as never), /Keis.list input must be an object/u],
      [() => keis.bind({ terms: null } as never), /terms/u],
      [() => keis.bind({ terms: document(), actor: "operator" } as never), /unknown field: actor/u],
      [() => keis.bind({ terms: document(), targetSelection: { kind: "current-branch" } } as never), /unknown field: targetSelection/u],
      [() => keis.bind({ repo, terms: document() } as never), /unknown field: repo/u],
      [() => keis.resolve({ repo } as never), /unknown field: repo/u],
      [() => keis.list({ repo } as never), /unknown field: repo/u],
      [() => keis.wait({ repo, contracts: [kei.id] } as never), /unknown field: repo/u],
      [() => keis.reconcile({ repo } as never), /unknown field: repo/u],
      [() => kei.amend({ reason: "Retarget", target: null, actor: "operator" } as never), /Unrecognized key: "actor"/u],
      [() => kei.amend({ target: null } as never), /reason/u],
      [() => kei.amend({ reason: " \t", target: null }), /amend reason must be nonblank/u],
      [() => kei.amend({ reason: "Just checking" }), /at least one of edits, target, gates, or after/u],
      [() => kei.review({ verdict: "satisfied", actor: "operator" } as never), /(?:unknown field: actor|Unrecognized key: "actor")/u],
      [() => kei.abandon({ actor: "operator" } as never), /unknown field: actor/u],
      [() => kei.abandon({ note: "legacy" } as never), /unknown field: note/u],
      [() => kei.abandon({ reason: " \t" }), /abandon reason must be a nonblank string/u],
      [() => kei.deliver({ actor: " " } as never), /unknown field: actor/u],
      [() => kei.review({ verdict: "satisfied", hooks: {} } as never), /(?:unknown field: hooks|Unrecognized key: "hooks")/u],
      [() => kei.previewDelivery({ requireBranchesToBeUpToDate: true } as never), /unknown field: requireBranchesToBeUpToDate/u],
      [() => debts.add({ title: "Unwritten", actor: "operator" } as never), /Unrecognized key.*actor/su],
      [() => debts.addDocument({ markdown: "---\ntitle: Unwritten\n---\n", actor: "operator" } as never), /unknown field: actor/u],
      [() => akumas.status({ path: world, akuma: "aku/worker/1234abcd" } as never), /unknown field: path/u],
      [() => akumas.wait({ akuma: [kei.id] }), /invalid Akuma: kei\//u],
      [() => akumas.tell({ extra: true, schema: {} } as never), /unknown field: extra$/u],
      [() => akumas.tell({ schema: {}, extra: true } as never), /unknown field: schema$/u],
    ] as const) {
      await assert.rejects(async () => run(), (error: unknown) => {
        assert.ok(error instanceof KeiyakuError);
        assert.equal(error.category, "invalid-input");
        assert.match(error.message, diagnostic);
        return true;
      }, String(diagnostic));
    }
    assert.equal(existsSync(marker), false, "validation must not invoke Git");
  });
});

test("SDK Tell rejects invalid attachment inputs before admission", async (t) => {
  const world = await World.at(temporaryDirectory(t, "kei-image-input-"));
  const akuma = Akumas.of(world).akuma("aku/claude/1a6e0001");
  const image = { mimeType: "image/png", data: "AA==" } as const;
  const large = { ...image, data: Buffer.alloc(5 * 1024 * 1024).toString("base64") };
  await assert.rejects(akuma.tell(null as never, { images: [image] }), { category: "invalid-input", message: /must be a string/u });
  await assert.rejects(akuma.tell(" ", { images: [] }), { category: "invalid-input", message: /nonblank/u });
  for (const [images, message] of [
    [null, /must be an array/u],
    [[{ ...image, mimeType: "image/svg+xml" }], /MIME type/u],
    [[{ ...image, data: "" }], /nonempty/u],
    [[{ ...image, data: "AA" }], /canonical base64/u],
    [[{ ...image, data: "AB==" }], /canonical base64/u],
    [[{ ...image, data: "AA==\n" }], /canonical base64/u],
    [Array(11).fill(image), /at most 10/u],
    [[{ ...image, data: Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64") }], /5 MiB/u],
    [[large, large, large, large], /16 MiB/u],
  ] as const) {
    await assert.rejects(akuma.tell("work", { images: images as never }), { category: "invalid-input", message });
  }
});

test("an unrepresentable target remains a typed bind refusal", async () => {
  const keis = Keis.of(await Repo.at(repositoryWithMain().path));
  const refused = await keis.bind({ terms: document(), target: "bad\0target" });
  assert.ok(refused.kind === "refused");
  assert.deepEqual(refused.reason, { kind: "invalid-target" });
});
