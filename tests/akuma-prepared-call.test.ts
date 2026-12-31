import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { prepareAkumaCall, publishAkumaCall } from "../src/akuma/akuma-call.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import type { BodyLauncher } from "../src/akuma/body-launch.js";
import { HeldAkumaLeash, finishBodyIfIdle, readSoul, readTell } from "../src/akuma/heart/index.js";
import { akumaRunRoot, pathsForAkumaId } from "../src/akuma/identity.js";
import { claudeProvider } from "../src/akuma/providers/claude/index.js";
import { KeiyakuError, Settings, World } from "../src/index.js";
import { akumasWithLauncher } from "../src/library/akumas.js";
import { noBodyLaunch } from "./support/akuma-fixtures.js";
import { answering } from "./support/akuma-tell.js";
import { deferred, temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-08-09T00:00:00.000Z";
const initialTell = { tellId: "stable-opening", body: "begin", initiator: "Submitter" };
const adapter = answering("first answer");

async function preparedFixture(t: TestContext) {
  const world = await World.at(temporaryDirectory(t, "keiyaku-prepared-call-"));
  const definitions = join(world, ".keiyaku", "akumas");
  const worker = join(definitions, "worker.md");
  const home = join(world, "home");
  mkdirSync(definitions, { recursive: true });
  writeFileSync(worker, "---\nprovider: claude\n---\nWork.\n");
  return { world, worker, definitions, home, load: () => Settings.load({ cwd: world, home }) };
}

const cleanBirth: BodyLauncher = async (launch) => {
  assert.ok(launch.seed);
  await driveAkumaBody(launch, adapter, { now: () => AT });
  return { completed: Promise.resolve({ diagnostic: "fixture Body completed" }), async cancel() {}, release() {} };
};

test("bounded spawn owns observation from allocation through its fast first answer", async (t) => {
  const { world, load } = await preparedFixture(t);
  const output = join(world, "trace.jsonl");
  writeFileSync(join(world, "trace.mjs"), `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: { id: "trace", apiVersion: 1 },
      activate() {
        const record = row => appendFileSync(${JSON.stringify(output)}, JSON.stringify(row) + "\\n");
        return {
          waitDeferral({ akumaIds }) {
            record(["acquire", akumaIds]);
            return { close() { record(["close"]); } };
          },
          signals: {
            "akuma.turn-outcome": signal => record(["produced", signal.akumaId, signal.turnSequence]),
            "akuma.outcome-observed": signal => record(["observe", signal.akumaId, signal.historyId])
          }
        };
      }
    };
  `);
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({
    plugins: { square: { enabled: false }, trace: { package: "./trace.mjs" } },
  }));
  const settings = await load();
  const trace = () => readFileSync(output, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const api = akumasWithLauncher(world, async launch => {
    if (launch.seed) {
      assert.deepEqual(trace(), [["acquire", [launch.seed.id]]]);
      assert.equal(await readSoul(launch.paths), null);
    }
    // Finish the entire Body before returning launch custody to exercise fast settlement.
    await driveAkumaBody(launch, adapter, { now: () => AT });
    return { completed: Promise.resolve({ diagnostic: "fixture finished" }), async cancel() {}, release() {} };
  });
  const result = await api.spawn({ akumaName: "worker", prompt: "work", mode: "wait", settings, signal: t.signal });
  assert.equal(result.answerState, "answered");
  assert.equal(result.answer, "first answer");
  const { akumaId, tellId } = result;
  const tell = await readTell(pathsForAkumaId(world, akumaId), tellId!);
  assert.ok(tell?.binding);
  const turn = tell.binding.turnSequence;
  assert.deepEqual(trace(), [["acquire", [akumaId]], ["produced", akumaId, turn], ["observe", akumaId, `turn/${turn}`], ["close"]]);
});

test("targeted spawn freezes the scoped personality and admits options once per birth", async (t) => {
  const { world, definitions, worker, home } = await preparedFixture(t);
  const homeDefs = join(home, "akumas");
  mkdirSync(homeDefs, { recursive: true });
  writeFileSync(join(definitions, "a-broken.md"), "Unrelated malformed definition");
  writeFileSync(join(definitions, "shared.md"), "---\nprovider: claude\nmodel: project-model\n---\n");
  writeFileSync(join(homeDefs, "bridge.md"), "---\nbase: shared\n---\n");
  writeFileSync(join(homeDefs, "shared.md"), "---\nprovider: claude\nmodel: home-model\nsystemPromptMode: replace\n---\nHome personality.\n");
  const admit = t.mock.method(claudeProvider, "admitOptions");
  const api = akumasWithLauncher(world, cleanBirth);
  const spawn = async (definition: string) => {
    writeFileSync(worker, definition);
    return (await api.spawn({ akumaName: "worker", home })).akumaId;
  };
  const inherited = await spawn("---\r\nbase: bridge\r\nhidden: true\r\n---\r\n \t\r\n");
  const overridden = await spawn("---\r\nbase: bridge\r\n---\r\nWorker override.\r\n");
  assert.deepEqual((await readSoul(pathsForAkumaId(world, inherited)))?.options, {
    model: "home-model", systemPrompt: "Home personality.\n", systemPromptMode: "replace",
  });
  assert.deepEqual((await readSoul(pathsForAkumaId(world, overridden)))?.options, {
    model: "home-model", systemPrompt: "Worker override.\n", systemPromptMode: "append",
  });
  assert.equal(admit.mock.callCount(), 2);
  await assert.rejects(spawn("---\nprovider: claude\nsystemPromptMode: append\n---\n   \n"), /systemPromptMode requires a nonempty Markdown body/u);
});

test("invalid builtin provider overrides refuse before allocation", async (t) => {
  const { world, home } = await preparedFixture(t);
  const api = akumasWithLauncher(world, noBodyLaunch);
  for (const [recipe, reason] of [
    [{ kind: "claude-agent-sdk", extra: true }, /unknown field: extra/u],
    [{ kind: "claude-agent-sdk", env: { TOKEN: false } }, /env\.TOKEN .*string/u],
  ] as const) {
    writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ providers: { claude: recipe } }));
    await assert.rejects(api.spawn({ akumaName: "worker", home }), (error: unknown) => {
      assert.ok(error instanceof KeiyakuError && error.code === "akuma-name");
      assert.equal(error.akumaName, "worker");
      assert.equal(error.absent, false);
      assert.match(error.reason!, reason);
      return true;
    });
  }
  assert.deepEqual(await readdir(akumaRunRoot(world)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  }), []);
});

test("launch failure after Soul publication keeps direct, immutable birth evidence", async (t) => {
  const { world, load } = await preparedFixture(t);
  const failure = Object.freeze(new TypeError("launcher failed after durable Soul"));
  const api = akumasWithLauncher(world, async launch => {
    await cleanBirth(launch);
    throw failure;
  });
  let child: string | undefined;
  await assert.rejects(api.spawn({ akumaName: "worker", settings: await load() }), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError && error.spawn);
    assert.equal(error.cause, failure);
    assert.equal(error.spawn.tellId, undefined);
    assert.ok(Object.isFrozen(error.spawn));
    child = error.spawn.akumaId;
    return true;
  });
  assert.ok(child);
  assert.equal((await api.akuma(child).status()).cwd, world);
});

test("canceling prepared readiness keeps the born child without admitting or stopping work", { timeout: 10_000 }, async (t) => {
  const { world, load } = await preparedFixture(t);
  const controller = new AbortController();
  const reason = new Error("stop after birth");
  const started = deferred<void>();
  const released = deferred<void>();
  let settleBody: (() => Promise<void>) | undefined;
  const prepared = await prepareAkumaCall(world, { settings: await load() }, {
    akumaName: "worker", cwd: world, initialTell, signal: controller.signal,
  }, {}, async ({ paths, seed }) => {
    const leash = await HeldAkumaLeash.try(paths);
    assert.ok(seed && leash);
    await leash.birth(paths, { ...seed, createdAt: AT });
    const body = await leash.recordBody(paths, { leashTakenAt: AT });
    settleBody = async () => {
      try {
        await finishBodyIfIdle(paths, { sequence: body.sequence, at: AT });
      } finally {
        leash.release();
      }
    };
    started.resolve();
    return {
      completed: new Promise(() => undefined),
      async cancel() { assert.fail("stopping readiness observation cannot stop the child"); },
      release: released.resolve,
    };
  });
  const publishing = publishAkumaCall(prepared);
  try {
    await started.promise;
    controller.abort(reason);
    const result = await publishing;
    await released.promise;
    const paths = pathsForAkumaId(world, result.id);
    assert.equal((await readSoul(paths))?.id, result.id);
    assert.equal(result.failure, reason);
    assert.equal(result.failureStage, "birth");
    assert.equal(result.tell, undefined);
    assert.equal(await readTell(paths, initialTell.tellId), null);
  } finally {
    await settleBody?.();
  }
});

for (const canceled of [false, true]) {
  test(`a ${canceled ? "canceled" : "failed"} first wake preserves the real initial Tell`, async (t) => {
    const { world, load } = await preparedFixture(t);
    const controller = new AbortController();
    const failure = new Error(canceled ? "cancel after admission" : "first wake failed");
    const prepared = await prepareAkumaCall(world, { settings: await load() }, {
      akumaName: "worker", cwd: world, initialTell, signal: controller.signal,
    }, {}, async launch => {
      if (launch.seed) return cleanBirth(launch);
      if (canceled) controller.abort(failure);
      throw failure;
    });
    const result = await publishAkumaCall(prepared);
    const paths = pathsForAkumaId(world, result.id);
    assert.equal((await readSoul(paths))?.id, result.id);
    assert.equal(result.tell?.admission.tellId, initialTell.tellId);
    const tell = await readTell(paths, initialTell.tellId);
    assert.equal(tell?.body, initialTell.body);
    assert.equal(tell?.initiator, initialTell.initiator);
    assert.equal(tell?.state, "pending");
    if (canceled) {
      assert.equal(result.failure, failure);
      assert.equal(result.failureStage, "wake");
      assert.deepEqual(result.tell?.wake, { kind: "pending" });
    } else {
      assert.deepEqual(result.tell?.wake, { kind: "failed", diagnostic: failure.message });
    }
  });
}
