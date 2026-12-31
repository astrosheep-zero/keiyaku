import { isKeiyakuError } from "../src/errors.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { harnessOwner } from "@astrosheep/square";
import { createKeiyakuMcpServer } from "../src/mcp/adapter.js";
import type { AkumaList } from "../src/library/akumas.js";
import type { AkumaCaller } from "../src/akuma/caller.js";
import { akumaId } from "../src/akuma/identity.js";
import { akumaExecutionEnvironment } from "../src/akuma/providers/execution-environment.js";
import { Akumas, Keiyaku } from "../src/index.js";
import { attributionDbPath, recordActions } from "../src/attribution/index.js";
import { writeFile } from "node:fs/promises";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { contractJournalPath } from "../src/git/identity.js";
import { GIT_REF, readGitPaths, repositoryAt, updateGitTree, writeBlob, writeCommit } from "../src/git/repository.js";
import type { ContractCatalogue } from "../src/protocol/read/status.js";
import type { DebtCatalogue } from "../src/debt/index.js";
import { akumaCallerFromEnvironment } from "../src/library/keiyaku-identity.js";
import { deliveryOwner } from "../src/library/keiyaku-attribution.js";
import { World } from "../src/world.js";
import { bornLineageAkuma } from "./support/akuma-fixtures.js";
import { cliJson, runCli } from "./support/cli-fixtures.js";
import { temporaryDirectory } from "./support/process.js";

test("CLI caller canonicalizes the actor World, prioritizes the complete pair and splits external identity once", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-cli-caller-");
  const target = join(root, "world");
  mkdirSync(target);
  symlinkSync(target, join(root, "alias"), "dir");
  assert.deepEqual(
    await akumaCallerFromEnvironment({
      KEIYAKU_ACTOR_ID: "aku/parent/1234abcd",
      KEIYAKU_ACTOR_WORLD: join(root, "alias"),
      KEIYAKU_EXTERNAL_CALLER: "malformed",
    }),
    { kind: "akuma", world: realpathSync(target), akumaId: "aku/parent/1234abcd" },
  );
  assert.equal(existsSync(join(target, ".keiyaku")), false, "attribution must not establish the caller's World");
  assert.deepEqual(await akumaCallerFromEnvironment({ KEIYAKU_EXTERNAL_CALLER: "slack:channel:thread" }), {
    kind: "external",
    integration: "slack",
    id: "channel:thread",
  });
  assert.equal(await akumaCallerFromEnvironment({}), undefined);
  for (const environment of [
    { KEIYAKU_ACTOR_ID: "aku/parent/1234abcd", KEIYAKU_EXTERNAL_CALLER: "slack:external" },
    { KEIYAKU_ACTOR_WORLD: target },
  ])
    await assert.rejects(akumaCallerFromEnvironment(environment), /both KEIYAKU_ACTOR_ID and KEIYAKU_ACTOR_WORLD/u);
  await assert.rejects(akumaCallerFromEnvironment({ KEIYAKU_EXTERNAL_CALLER: "missing-colon" }), /<integration>:<id>/u);
});

test("delivery owner prefers explicit opaque owner, then native coordinates, and strips child host identity", () => {
  for (const [variable, channel] of [
    ["CLAUDE_CODE_SESSION_ID", "claude-code"],
    ["CODEX_THREAD_ID", "codex"],
    ["OPENCODE_SESSION_ID", "opencode"],
    ["PI_SESSION_ID", "pi"],
    ["ANTIGRAVITY_CONVERSATION_ID", "antigravity"],
  ] as const)
    assert.equal(
      deliveryOwner({ [variable]: "session", PASEO_AGENT_ID: "fallback" }),
      harnessOwner({ channel, session: "session" }),
    );
  assert.equal(
    deliveryOwner({ CLAUDE_CODE_SESSION_ID: "session", CLAUDE_CODE_CHILD_SESSION: "1", PASEO_AGENT_ID: "fallback" }),
    harnessOwner({ channel: "claude-code", session: "session" }),
  );
  assert.equal(deliveryOwner({ PASEO_AGENT_ID: "managed" }), harnessOwner({ channel: "paseo", session: "managed" }));
  assert.equal(
    deliveryOwner({ KEIYAKU_INITIATOR: "  custom:opaque  ", PI_SESSION_ID: "one", CODEX_THREAD_ID: "two" }),
    "custom:opaque",
  );
  assert.equal(
    deliveryOwner({ KEIYAKU_INITIATOR: "  ", PI_SESSION_ID: "one" }),
    harnessOwner({ channel: "pi", session: "one" }),
  );
  assert.equal(deliveryOwner({ PI_SESSION_ID: "one", CODEX_THREAD_ID: "two", PASEO_AGENT_ID: "fallback" }), undefined);
  assert.equal(deliveryOwner({ CLAUDE_CODE_CHILD_SESSION: "1", PASEO_AGENT_ID: "fallback" }), undefined);
  assert.equal(deliveryOwner({}), undefined);
  const child = akumaExecutionEnvironment(
    {
      PI_SESSION_ID: "parent-session",
      KEIYAKU_INITIATOR: "parent-owner",
      KEIYAKU_EXTERNAL_CALLER: "paseo:parent",
      PATH: "/usr/bin",
    },
    {},
  );
  assert.equal(child.PI_SESSION_ID, undefined);
  assert.equal(child.KEIYAKU_INITIATOR, undefined);
  assert.equal(child.KEIYAKU_EXTERNAL_CALLER, undefined);
  assert.equal(child.PATH, "/usr/bin");
});

test("ls --mine selects this process caller's World-local descendants", async (t) => {
  const root = await World.at(temporaryDirectory(t, "keiyaku-cli-caller-roster-"));
  const external: AkumaCaller = { kind: "external", integration: "test", id: "root" };
  const born = (akumaName: string, draw: string, createdAt: string, caller: AkumaCaller) =>
    bornLineageAkuma({ root, akumaName, draw, createdAt, caller });
  const direct = await born("worker", "dddd0001", "2026-08-08T00:00:01.000Z", external);
  const sibling = await born("worker", "dddd0002", "2026-08-08T00:00:02.000Z", external);
  const grandchild = await born("intern", "dddd0003", "2026-08-08T00:00:03.000Z", {
    kind: "akuma",
    world: root,
    akumaId: direct.id,
  });
  const unrelated = await born("intern", "dddd0004", "2026-08-08T00:00:04.000Z", {
    kind: "external",
    integration: "other",
    id: "elsewhere",
  });
  const environment = { KEIYAKU_EXTERNAL_CALLER: "test:root" };
  const facet = Keiyaku.for({ cwd: root, environment });
  const selectedFacet = await facet.ls({ selector: "aku/*/*", mine: true, lifecycle: "settled" });
  assert.equal(selectedFacet.kind, "akuma-catalogue");
  if (selectedFacet.kind !== "akuma-catalogue") assert.fail("wrong catalogue");
  const { observedAt: _facetTime, ...facetList } = selectedFacet;
  const { observedAt: _nativeTime, ...nativeList } = await Akumas.of(root).list({
    caller: external,
    selection: "settled",
  });
  assert.deepEqual(facetList, nativeList);
  const childEnvironment = { KEIYAKU_ACTOR_ID: direct.id, KEIYAKU_ACTOR_WORLD: root };
  const selectedChild = await Keiyaku.for({ cwd: root, environment: childEnvironment }).ls({
    selector: "aku/*/*",
    mine: true,
    lifecycle: "settled",
  });
  if (selectedChild.kind !== "akuma-catalogue") assert.fail("wrong catalogue");
  const { observedAt: _childTime, ...childList } = selectedChild;
  const { observedAt: _nativeChildTime, ...nativeChildList } = await Akumas.of(root).list({
    caller: { kind: "akuma", world: root, akumaId: direct.id },
    selection: "settled",
  });
  assert.deepEqual(childList, nativeChildList);

  const shorthand = await cliJson<AkumaList>(["-C", root, "ls", "--mine", "--settled"], { environment });
  const globbed = await cliJson<AkumaList>(["-C", root, "ls", "aku/*/*", "--mine", "--settled"], { environment });
  assert.equal(shorthand.exit, 0, shorthand.stderr);
  assert.deepEqual(shorthand.value.rows, globbed.value.rows, "the shorthand and the complete Akuma catalogue agree");
  assert.deepEqual(
    (shorthand.value.rows ?? []).map((row) => row.id),
    [grandchild.id, sibling.id, direct.id],
  );
  assert.deepEqual(
    (shorthand.value.rows ?? []).map((row) => ("parentAkumaId" in row ? row.parentAkumaId : undefined)),
    [direct.id, undefined, undefined],
    "each row names its immediate Akuma parent, never the original caller",
  );
  assert.equal(
    (shorthand.value.rows ?? []).some((row) => row.id === unrelated.id),
    false,
  );
  const text = await runCli(["-C", root, "ls", "aku/*/*", "--mine", "--settled"], { environment });
  assert.equal(text.exit, 0, text.stderr);
  const blocks = text.stdout.split("\n\n");
  const descendantBlock = blocks.find((block) => block.includes(`${grandchild.id}  `));
  assert.ok(descendantBlock, "the descendant remains in the filtered catalogue");
  assert.ok(descendantBlock.includes(`by ${direct.id}`), "the descendant names its immediate parent");
  const directBlock = blocks.find((block) => block.includes(`${direct.id}  `));
  assert.ok(directBlock, "the direct child remains in the filtered catalogue");
  assert.doesNotMatch(directBlock, /\bby aku\//u, "a direct child names no calling Akuma");
  assert.doesNotMatch(text.stdout, /dddd0004/u);
  const childListCli = await cliJson<AkumaList>(["-C", root, "ls", "aku/*/*", "--mine", "--settled"], {
    environment: childEnvironment,
  });
  assert.deepEqual(
    (childListCli.value.rows ?? []).map((row) => row.id),
    [grandchild.id],
  );
  const childText = await runCli(["-C", root, "ls", "aku/*/*", "--mine", "--settled"], {
    environment: childEnvironment,
  });
  assert.equal(childText.exit, 0, childText.stderr);
  assert.match(childText.stdout, /aku\/intern\/dddd0003/u);
  assert.doesNotMatch(childText.stdout, /\u00b7 by/u);

  for (const [mcpEnvironment, byParent] of [
    [{ KEIYAKU_EXTERNAL_CALLER: "test:root" }, true],
    [childEnvironment, false],
  ] as const) {
    const frozenInput = { ...mcpEnvironment };
    const adapter = createKeiyakuMcpServer({ cwd: root, environment: frozenInput, version: "test" });
    Object.assign(frozenInput, { KEIYAKU_ACTOR_ID: unrelated.id, KEIYAKU_ACTOR_WORLD: root });
    const client = new Client({ name: "mine-caller", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), adapter.server.connect(b)]);
    try {
      await client.listTools();
      const response = await client.callTool({
        name: "ls",
        arguments: { selector: "aku/*/*", mine: true, lifecycle: "settled" },
      });
      assert.equal(response.isError, false);
      const responseText = (response.content as { text: string }[])[0]!.text;
      assert.ok(responseText.includes(grandchild.id));
      assert.equal(responseText.includes(`by ${direct.id}`), byParent);
      assert.ok(!responseText.includes(unrelated.id), "server caller and presentation use the same frozen input");
    } finally {
      await client.close();
      await adapter.close();
    }
  }
});

test("Contract and Debt fleets scope CLI, invocation, and MCP before lifecycle bounds", async (t) => {
  const repo = repositoryWithMain();
  const world = await World.at(repo.path);
  const elsewhere = await World.at(temporaryDirectory(t, "mine-elsewhere-"));
  const a = akumaId({ akumaName: "worker", suffix: "12345678" });
  const b = akumaId({ akumaName: "worker", suffix: "87654321" });
  const root = { kind: "external", integration: "test", id: "root" } as const;
  const child = { kind: "akuma", world, akumaId: a } as const;
  await recordActions(world, [{ entityId: a, action: "spawn", caller: root }, { entityId: b, action: "spawn", caller: child }]);
  const descendantEnv = { KEIYAKU_ACTOR_ID: b, KEIYAKU_ACTOR_WORLD: world };
  const descendant = Keiyaku.for({ cwd: world, environment: descendantEnv });
  const other = Keiyaku.for({ cwd: world, environment: { KEIYAKU_EXTERNAL_CALLER: "other:elsewhere" } });
  const active = accepted(await descendant.bind({ terms: document(), target: null, gates: ["reviewed"] }));
  const settled = accepted(await descendant.bind({ terms: document(), target: null, gates: ["reviewed"] }));
  accepted(await descendant.abandon({ selector: settled.contractId }));
  const otherContract = accepted(await other.bind({ terms: document(), target: null, gates: ["reviewed"] }));
  const debt = accepted(await descendant.debtAdd({ title: "Fleet active" }));
  const done = accepted(await descendant.debtAdd({ title: "Fleet done" }));
  accepted(await descendant.debtUpdate({ debt: done.id, state: "done" }));
  accepted(await other.debtAdd({ title: "Other active" }));
  const rootEnv = { KEIYAKU_EXTERNAL_CALLER: "test:root" };
  for (const environment of [rootEnv, { KEIYAKU_ACTOR_ID: a, KEIYAKU_ACTOR_WORLD: world }]) {
    const api = Keiyaku.for({ cwd: world, environment });
    const activeContracts = await api.ls({ selector: "kei/", mine: true, limit: 1 }) as ContractCatalogue;
    assert.deepEqual(activeContracts.rows?.map((row) => row.id), [active.contractId]);
    assert.equal(activeContracts.more, undefined);
    const settledContracts = await api.ls({ selector: "kei/", mine: true, lifecycle: "settled" }) as ContractCatalogue;
    assert.deepEqual(settledContracts.rows?.map((row) => row.id), [settled.contractId]);
    assert.equal((await api.ls({ selector: "kei/", mine: true, lifecycle: "all", limit: 1 }) as ContractCatalogue).more, true);
    const activeDebts = await api.ls({ selector: "debt/", mine: true, limit: 1 }) as DebtCatalogue;
    assert.ok("rows" in activeDebts);
    assert.deepEqual(activeDebts.rows.map((row) => row.id), [debt.id]);
    assert.equal(activeDebts.more, undefined);
    const settledDebts = await api.ls({ selector: "debt/", mine: true, lifecycle: "settled" }) as DebtCatalogue;
    assert.ok("rows" in settledDebts);
    assert.deepEqual(settledDebts.rows.map((row) => row.id), [done.id]);
    const allDebts = await api.ls({ selector: "debt/", mine: true, lifecycle: "all", limit: 1 }) as DebtCatalogue;
    assert.ok("rows" in allDebts);
    assert.equal(allDebts.more, true);
  }
  const unrelated = Keiyaku.for({ cwd: world, environment: { KEIYAKU_EXTERNAL_CALLER: "other:nobody" } });
  assert.equal((await unrelated.ls({ selector: "kei/", mine: true }) as ContractCatalogue).rows, undefined);
  const noDebts = await unrelated.ls({ selector: "debt/", mine: true }) as DebtCatalogue;
  assert.ok("rows" in noDebts);
  assert.deepEqual(noDebts.rows, []);
  const cliContracts = await cliJson<ContractCatalogue>(["-C", elsewhere, "--repo", world, "ls", "kei/", "--mine", "--settled", "--limit", "1"], { environment: rootEnv });
  assert.equal(cliContracts.exit, 0, cliContracts.stderr);
  assert.deepEqual(cliContracts.value.rows?.map((row) => row.id), [settled.contractId]);
  const cliDebts = await cliJson<DebtCatalogue>(["-C", world, "ls", "debt/", "--mine", "--all", "--limit", "1"], { environment: rootEnv });
  assert.equal(cliDebts.exit, 0, cliDebts.stderr);
  assert.ok("rows" in cliDebts.value);
  assert.equal(cliDebts.value.more, true);
  const adapter = createKeiyakuMcpServer({ cwd: world, environment: rootEnv, version: "test" });
  const client = new Client({ name: "mine-entity", version: "1" });
  const [aTransport, bTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(aTransport), adapter.server.connect(bTransport)]);
  try {
    for (const [selector, id] of [["kei/", active.contractId], ["debt/", debt.id]] as const) {
      const response = await client.callTool({ name: "ls", arguments: { selector, mine: true } });
      assert.equal(response.isError, false);
      assert.match((response.content as { text: string }[])[0]!.text, new RegExp(id));
    }
  } finally {
    await client.close();
    await adapter.server.close();
  }
  const git = await repositoryAt(world);
  const corruptPaths = [contractJournalPath(active.contractId), contractJournalPath(otherContract.contractId)];
  const snapshot = await readGitPaths(git, corruptPaths);
  const bad = await writeBlob(git, "bad journal\n");
  const tree = await updateGitTree(git, snapshot.tree, new Map(corruptPaths.map((path) => [path, { oid: bad }])));
  const commit = await writeCommit({ repository: git, tree, parent: snapshot.commit });
  repo.run(["update-ref", GIT_REF, commit, snapshot.commit!]);
  const partial = await Keiyaku.for({ cwd: world, environment: rootEnv }).ls({ selector: "kei/", mine: true }) as ContractCatalogue;
  assert.equal(partial.skipped, 1, "only the unreadable fleet journal contributes to skipped");
  assert.equal(partial.rows, undefined);
  await writeFile(attributionDbPath(world), "corrupt");
  for (const selector of ["kei/", "debt/"] as const)
    await assert.rejects(Keiyaku.for({ cwd: world, environment: rootEnv }).ls({ selector, mine: true }), (error: unknown) => isKeiyakuError(error, "authority-corruption"));
  await assert.rejects(Keiyaku.for({ cwd: world, environment: { KEIYAKU_ACTOR_ID: a, KEIYAKU_ACTOR_WORLD: elsewhere } }).ls({ selector: "debt/", mine: true }), (error: unknown) => isKeiyakuError(error, "authority-corruption"));
});

test("ls --mine usage failures retain single-line native diagnostics", async (t) => {
  const root = await World.at(temporaryDirectory(t, "keiyaku-cli-caller-refusal-"));
  const facet = Keiyaku.for({ cwd: root, environment: {} });
  let diagnostic = "";
  await assert.rejects(facet.ls({ selector: "aku/*/*", mine: true }), (error: unknown) => {
    assert.ok(isKeiyakuError(error, "usage"));
    diagnostic = error.message;
    return true;
  });
  const json = await cliJson<{ disposition: string; category: string; diagnostic: string }>(
    ["-C", root, "ls", "--mine"],
    { environment: {} },
  );
  assert.equal(json.exit, 64);
  assert.equal(json.stderr, "");
  assert.equal(json.value.disposition, "usage");
  assert.equal(json.value.category, "invalid-input");
  assert.equal(json.value.diagnostic, diagnostic);
  assert.doesNotMatch(json.value.diagnostic, /[\r\n]/u);

  for (const selector of ["kei/", "debt/"] as const) {
    await assert.rejects(facet.ls({ selector, mine: true }), (error: unknown) => isKeiyakuError(error, "usage"));
    await assert.rejects(
      Keiyaku.for({ cwd: root, environment: { CODEX_THREAD_ID: "codex", PI_SESSION_ID: "pi" } }).ls({
        selector,
        mine: true,
      }),
      (error: unknown) => isKeiyakuError(error, "usage"),
    );
  }
  const absent = temporaryDirectory(t, "mine-absent-");
  assert.deepEqual(
    await Keiyaku.for({ cwd: absent, environment: { KEIYAKU_EXTERNAL_CALLER: "test:root" } }).ls({
      selector: "debt/",
      mine: true,
    }),
    { kind: "debt-catalogue", absent: true },
  );
  await assert.rejects(
    Keiyaku.for({ cwd: absent, environment: {} }).ls({ selector: "debt/", mine: true }),
    (error: unknown) => isKeiyakuError(error, "usage"),
  );
  await assert.rejects(
    facet.ls({ selector: "aku/*/*", mine: true }),
    (error: unknown) =>
      isKeiyakuError(error, "usage") &&
      /listing the caller's own Akumas requires a caller identity/u.test(error.message),
  );
  const missing = await runCli(["-C", root, "ls", "--mine"], { environment: {} });
  assert.equal(missing.exit, 64);
  assert.match(missing.stderr, /listing the caller's own Akumas requires a caller identity/u);
  for (const [environment, message] of [
    [
      { CODEX_THREAD_ID: "codex", PI_SESSION_ID: "pi" },
      /Ambiguous native host caller: CODEX_THREAD_ID, PI_SESSION_ID/u,
    ],
    [{ KEIYAKU_ACTOR_ID: "aku/parent/1234abcd" }, /requires both KEIYAKU_ACTOR_ID and KEIYAKU_ACTOR_WORLD/u],
  ] as const) {
    const ambiguous = await runCli(["-C", root, "ls", "--mine"], { environment });
    assert.equal(ambiguous.exit, 64);
    assert.match(ambiguous.stderr, message);
  }
});
