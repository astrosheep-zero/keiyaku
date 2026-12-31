import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Akumas } from "../src/index.js";
import { World } from "../src/world.js";
import { acpStdioAgent } from "./support/acp-host-fixture.js";
import { akumaBodyPidReceiptImport, appendNodeOptionsImport, removeTempDirectory, waitForPidReceiptExit } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();
const packagedCli = fileURLToPath(new URL("../build/src/cli/index.js", import.meta.url));
const exec = promisify(execFile);

function packagedWorld(root: string) {
  const home = join(root, "home");
  const pidReceipt = join(root, "body-pids");
  const env = {
    ...process.env, KEIYAKU_HOME: home, KEIYAKU_TEST_AKUMA_BODY_PID_RECEIPT: pidReceipt,
    NODE_OPTIONS: appendNodeOptionsImport(akumaBodyPidReceiptImport()),
  };
  const agent = join(root, "fake-acp.mjs");
  mkdirSync(join(root, ".keiyaku"));
  mkdirSync(join(home, "akumas"), { recursive: true });
  writeFileSync(join(home, "akumas", "worker.md"), "---\nprovider: fake-acp\n---\n");
  writeFileSync(join(root, ".keiyaku", "settings.json"), JSON.stringify({
    plugins: { square: { package: "@astrosheep/square/keiyaku", enabled: false } },
    providers: { "fake-acp": {
      kind: "acp", executable: process.execPath, config: { argvBefore: [agent], argvAfter: [] },
    } },
  }));
  writeFileSync(agent, acpStdioAgent({
    prompt: `async ({ params, client }) => {
      const input = params.prompt.map((block) => block.text).join("");
      if (input === "hold") await new Promise(() => {});
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer to " + input } },
      });
      return { stopReason: "end_turn" };
    }`,
  }));
  return {
    pidReceipt,
    async cli(expected: number, ...args: string[]) {
      const result = await exec(process.execPath, [packagedCli, "-C", root, ...args], { cwd: root, env, timeout: 35_000 })
        .then((output) => ({ ...output, code: 0 }), (error) => {
          if (typeof error.code !== "number") throw error;
          return { stdout: String(error.stdout), stderr: String(error.stderr), code: error.code };
        });
      assert.equal(result.code, expected, result.stderr || result.stdout);
      return result;
    },
  };
}

test("packaged prompt-free Spawn, Tell admission and exact answer, and plural Wait", { timeout: 120_000 }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "keiyaku-observing-")));
  const { pidReceipt, cli } = packagedWorld(root);
  const akumas = Akumas.of(await World.at(root));
  let running = false;
  let witnessed = false;
  try {
    const refused = await cli(64, "spawn", "worker", "--bare", "--wait", "1s", "prompt");
    assert.match(refused.stderr, /option --wait is not valid for spawn/u);

    const born = await cli(0, "spawn", "worker", "--bare", "--alias", "@answer");
    assert.match(born.stdout, /spawned aku\/worker\/[0-9a-f]{8} \(@answer\)/u);
    assert.doesNotMatch(born.stdout, /turn\/|tell/u);
    const admitted = await cli(0, "tell", "@answer", "the first input");
    assert.match(admitted.stdout, /told aku\/worker\/[0-9a-f]{8}/u);
    assert.doesNotMatch(admitted.stdout, /answer to the first input/u);
    const first = await cli(0, "wait", "@answer", "--duration", "20s");
    assert.match(first.stdout, /^[ \t]*answer to the first input$/mu);
    const second = await cli(0, "tell", "@answer", "--wait", "30s", "the second input");
    assert.match(second.stdout, /^[ \t]*answer to the second input$/mu);
    assert.doesNotMatch(second.stdout, /answer to the first input/u);

    await cli(0, "spawn", "worker", "--bare", "--alias", "@held", "hold");
    running = true;
    const plural = await cli(75, "wait", "@held", "@answer", "--any", "--duration", "20s");
    assert.match(plural.stdout, /aku\/worker\/[0-9a-f]{8} \(@held\) +running\b/u);
    assert.match(plural.stdout, /aku\/worker\/[0-9a-f]{8} \(@answer\) +done turn\/\d+/u);
    witnessed = true;
  } finally {
    try {
      if (running) {
        const killed = await akumas.kill({ akuma: "@held" });
        assert.ok(["killed", "already-killed", "already-stopped"].includes(killed.results[0]?.outcome ?? ""), JSON.stringify(killed));
        const waited = await akumas.wait({ akuma: ["@held"], timeoutMs: 10_000 });
        assert.equal(waited.reason, "completed", JSON.stringify(waited));
      }
      await waitForPidReceiptExit(pidReceipt, 15_000, { requireBirth: witnessed });
      await removeTempDirectory(root);
    } catch (error) {
      t.diagnostic(`retained fixture ${root}: ${String(error)}`);
      throw error;
    }
  }
});
