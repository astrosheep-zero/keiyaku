import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { BodyLaunch } from "../src/akuma/body-launch.js";
import { keiyakuExecutionInstructions } from "../src/akuma/execution-instructions.js";
import { readSoul } from "../src/akuma/heart/index.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import { createProviderAttempt, type DriveInput } from "../src/akuma/provider.js";
import { bodyExecutionContext } from "../src/body-host.js";
import { contractId } from "../src/core/facts/types.js";
import { publishDispatch } from "../src/dispatch/index.js";
import { repositoryAt } from "../src/git/repository.js";
import { World } from "../src/world.js";
import { allocatedHeart, driveWithTell } from "./support/akuma-fixtures.js";
import { agentEvents, fixtureAdapter } from "./support/akuma-tell.js";
import { makeGitRepository } from "./support/git.js";
import { temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

for (const [label, bare] of [["enabled", false], ["bare", true], ["legacy", undefined]] as const) {
  test(`runtime instructions: ${label} birth through wake`, async (t) => {
    const world = await World.at(bare === false ? makeGitRepository().path : temporaryDirectory(t, "keiyaku-runtime-"));
    writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: { square: { enabled: false } } }));
    const { id, paths } = await allocatedHeart(world, "worker", "1234abcd");
    const options = { systemPrompt: "Original personality", systemPromptMode: "replace" as const };
    const launch: BodyLaunch = {
      paths,
      completion: { contractId: "kei/launch-intent" },
      seed: {
        id, akumaName: "worker", cwd: world, options, origin: { kind: "direct" },
        provider: { name: "claude", kind: "claude-agent-sdk" },
        ...(bare === undefined ? {} : { bare }),
      },
    };
    const seen: DriveInput[] = [];
    const drive = (input: DriveInput) => createProviderAttempt(input.signal, async () => {
      seen.push(input);
      return {
        admission: { fence: "accepted" },
        events: agentEvents({ type: "session", coordinate: { sessionId: "native-session" } }),
        completion: Promise.resolve({ kind: "answered" as const, answer: "done" }),
      };
    });
    const adapter = { ...fixtureAdapter(drive), resume: drive };
    const optedOut = { world, executionAssociation: async () => assert.fail("opt-out must not read association") };
    const runtime = bare === false ? await bodyExecutionContext(launch) : optedOut;
    await driveWithTell(launch, "first", adapter, runtime);

    const wake = { paths };
    if (bare === false) {
      assert.deepEqual(await runtime.executionAssociation(), { contractId: "kei/launch-intent" });
      const admitted = await publishDispatch({
        repository: await repositoryAt(world), akumaId: id, contractId: contractId("kei/persisted-owner"),
      });
      assert.equal(admitted.kind, "dispatched");
      assert.deepEqual(await runtime.executionAssociation(), { contractId: "kei/persisted-owner" },
        "later reads must not freeze launch intent");
    }
    await driveWithTell(wake, { id: "next", body: "second" }, adapter,
      bare === false ? await bodyExecutionContext(wake) : optedOut);
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[1]?.launchTells, [{ id: "next", text: "second" }]);
    assert.deepEqual(seen.map(input => input.options), [options, options]);
    const soul = await readSoul(paths);
    assert.ok(soul);
    assert.deepEqual(soul.options, options);
    assert.equal(soul.bare, bare);
    assert.equal("contractId" in soul, false);

    const instructions = seen.map(input => input.runtimeInstructions);
    if (bare !== false) {
      assert.deepEqual(instructions, [undefined, undefined]);
      assert.equal(keiyakuExecutionInstructions(soul), undefined);
      return;
    }
    const [opening, resumed] = instructions;
    assert.match(opening!, /Contract context \(not a Dispatch receipt\): kei\/launch-intent/u);
    assert.doesNotMatch(resumed!, /kei\/launch-intent/u);
    for (const text of instructions) {
      assert.ok(text);
      assert.equal(text.split("<keiyaku>").length - 1, 1);
      assert.ok(text.includes(id));
    }
    assert.match(resumed!, /Contract context \(not a Dispatch receipt\): kei\/persisted-owner/u);
    assert.match(resumed!, /Read `\.keiyaku\/KEIYAKU\.md`/u);
    assert.match(resumed!, /Use `keiyaku report/u);

    const fork = { ...soul, id: parseAkumaId("aku/worker/facef00d").id,
      origin: { kind: "fork", parent: soul.id, at: "turn/1" } as const };
    const own = keiyakuExecutionInstructions(fork)!;
    assert.ok(own.includes(fork.id));
    assert.ok(!own.includes(id), "fork source is lineage, not active identity");
    assert.match(own, /supersedes any earlier Keiyaku execution context/u);
    assert.doesNotMatch(own, /Contract context|\.keiyaku\/KEIYAKU\.md/u);
    assert.equal(keiyakuExecutionInstructions({ ...fork, bare: true }),
      "Any inherited Keiyaku execution context is inactive for this execution.");
  });
}
