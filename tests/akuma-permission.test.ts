import { Akumas } from "../src/index.js";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { akumaStatusSchema } from "../src/akuma/akuma.js";
import { activitySlice } from "../src/akuma/heart/index.js";
import { withHeartTransaction } from "../src/akuma/heart/storage.js";
import { pruneActivityFacts } from "../src/akuma/heart/timeline.js";
import { decodeAgentEvent, encodeAgentEvent, type AgentEvent } from "../src/akuma/provider.js";
import { createOpencodeProvider } from "../src/akuma/providers/opencode-sdk/index.js";
import { snapshotText } from "../src/cli/render/akuma-activity.js";
import { World } from "../src/world.js";
import { allocatedHeart, driveWithTell } from "./support/akuma-fixtures.js";
import { opencodeFixture } from "./support/opencode-v2.js";
import { temporaryDirectory, waitForCondition } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

test("native permission waits reach public status, clear on reply, and end with their Turn", { timeout: 30_000 }, async (t) => {
  const root = temporaryDirectory(t, "keiyaku-permission-status-");
  mkdirSync(join(root, ".keiyaku"), { recursive: true });
  writeFileSync(join(root, ".keiyaku", "settings.json"), JSON.stringify({
    plugins: { square: { package: "@astrosheep/square/keiyaku", enabled: false } },
  }));
  const world = await World.at(root);
  const allocated = await allocatedHeart(root, "opencode", "99840001");
  const native = opencodeFixture(t);
  const controller = new AbortController();
  const body = driveWithTell({
    paths: allocated.paths,
    seed: { id: allocated.id, akumaName: "opencode", provider: { name: "opencode", kind: "opencode-sdk" },
      options: {}, cwd: root, origin: { kind: "direct" } },
  }, "read outside the working directory", createOpencodeProvider(undefined, native.open), { world, signal: controller.signal });
  const handle = Akumas.of(world).akuma(allocated.id);
  const path = "/outside/work/secret.txt";
  const activity = async () => (await activitySlice(allocated.paths)).rows;
  const prune = () => withHeartTransaction(allocated.paths, (database) => pruneActivityFacts(database, 3, true));
  const permissionHistory = async () => (await activity()).flatMap((fact) =>
    fact.kind === "activity" && fact.event.type === "permission" ? [fact.event.requests] : []);
  const noteCount = async () => (await activity()).filter((fact) => fact.kind === "activity" && fact.event.type === "note").length;
  const floodNarration = async () => {
    const before = await noteCount();
    for (let index = 0; index < 8; index += 1) native.push("session.compaction.ended");
    await waitForCondition("later narration", async () => await noteCount() === before + 8);
  };
  try {
    await waitForCondition("native prompt admission", () => native.prompts.length === 1);
    native.started(native.prompts[0]!.body.id);
    native.push("session.tool.input.started", { id: "tool-read", name: "read", assistantMessageID: "msg_assistant" });
    native.push("session.tool.called", { id: "tool-read", input: { filePath: path }, assistantMessageID: "msg_assistant" });
    const ask = () => native.push("permission.asked", {
      id: "per_read", action: "external_directory", resources: [path],
      source: { type: "tool", id: "tool-read", messageID: "msg_assistant" },
    });
    ask();
    await waitForCondition("public pending permission", async () => (await handle.status()).awaiting !== undefined);
    const status = akumaStatusSchema.parse(await handle.status());
    assert.equal(status.life, "running", "an approval wait is work evidence, not a new lifecycle state");
    assert.deepEqual(status.awaiting?.requests, [{ id: "per_read", action: "external_directory", resources: [path], tool: "read" }]);
    const observed: AgentEvent = { type: "permission", requests: status.awaiting!.requests };
    assert.deepEqual(decodeAgentEvent(encodeAgentEvent(observed)), observed);
    assert.ok(status.awaiting!.id > 0);
    const context = { columns: 40, color: false };
    assert.match(snapshotText(status, context), /Awaiting approval:.*external_directory.*read.*\/outside\/work\/secret\.txt/u);

    // Ordinary narration cannot displace an open permission wait from the status window.
    await floodNarration();
    assert.deepEqual((await handle.status()).awaiting, status.awaiting);

    native.push("permission.replied", { requestID: "per_read", reply: "once" });
    await waitForCondition("cleared public permission", async () => (await handle.status()).awaiting === undefined);
    assert.match((await handle.status()).activity!, /read.*\/outside\/work\/secret\.txt/u);
    ask();
    await waitForCondition("another pending permission", async () => (await handle.status()).awaiting !== undefined);
    const pending = (await handle.status()).awaiting;
    assert.deepEqual((await permissionHistory()).map((requests) => requests.length), [1, 0, 1]);
    await floodNarration();
    await prune();
    assert.deepEqual((await handle.status()).awaiting, pending, "the open permission survives pruning");
    native.push("permission.replied", { requestID: "per_read", reply: "once" });
    await waitForCondition("cleared retained permission", async () => (await handle.status()).awaiting === undefined);
    await floodNarration();
    await prune();
    assert.equal((await handle.status()).awaiting, undefined);
    assert.deepEqual(await permissionHistory(), [[]], "only the current clear is protected, not obsolete requests");

    ask();
    await waitForCondition("pending permission at completion", async () => (await handle.status()).awaiting !== undefined);
    native.complete("finished");
    await body;
    const ended = await handle.status();
    assert.equal(ended.life, "asleep");
    assert.equal(ended.turn, undefined);
    assert.equal(ended.awaiting, undefined, "a terminal Turn clears an unanswered observation too");
  } finally {
    controller.abort();
    await body;
  }
});
