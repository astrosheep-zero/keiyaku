import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { emitPluginSignal, outcomePluginObserver } from "../src/plugin/akuma-signals.js";
import { pluginRuntime } from "../src/plugin/runtime.js";
import { Settings } from "../src/settings.js";
import { World } from "../src/world.js";
import { deferred, restoreEnvironmentValues, temporaryDirectory } from "./support/process.js";

const started = { kind: "akuma.turn-started", akumaId: "aku/example", turnSequence: 1 } as const;

function fixture(t: TestContext) {
  const root = temporaryDirectory(t, "keiyaku-plugin-runtime-");
  const home = join(root, "home");
  const bin = join(root, "bin");
  const output = join(root, "trace");
  for (const path of [home, bin, join(root, "plugins"), join(root, ".keiyaku")]) mkdirSync(path);
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PATH = bin;
  t.after(() => restoreEnvironmentValues(previous));
  const diagnostics: string[] = [];
  const reportDiagnostic = (diagnostic: string) => { diagnostics.push(diagnostic); };
  return {
    root, home, bin, output, diagnostics, reportDiagnostic,
    plugin(name: string, source: string) {
      writeFileSync(join(root, "plugins", `${name}.mjs`), source);
      return { package: `./plugins/${name}.mjs`, config: { trace: output } };
    },
    select(plugins: Readonly<Record<string, unknown>>) {
      writeFileSync(join(root, ".keiyaku", "settings.json"), JSON.stringify({ plugins }));
    },
    trace() {
      return existsSync(output) ? readFileSync(output, "utf8").trim().split("\n").filter(Boolean) : [];
    },
    async runtime() {
      return await pluginRuntime({ world: await World.at(root), reportDiagnostic });
    },
  };
}

function deadlineClock(t: TestContext): (milliseconds: number) => void {
  let now = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => now);
  return (milliseconds) => {
    now += milliseconds;
    t.mock.timers.tick(milliseconds);
  };
}

// Plugin readiness is real module I/O, not part of the mocked deadline clock.
async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "timed out waiting for plugin effect");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function recordingPlugin(name: string, tag: string): string {
  return `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: { id: ${JSON.stringify(name)}, apiVersion: 1 },
      activate({ config }) {
        return { signals: { "akuma.turn-started": (signal) => {
          appendFileSync(config.trace, ${JSON.stringify(tag)} + ":" + signal.akumaId + "\\n");
        } } };
      },
    };
  `;
}

test("project-shadowed plugins and independent activation failures share one runtime", async (t) => {
  const f = fixture(t);
  const working = f.plugin("working", recordingPlugin("working", "project"));
  const invalid = f.plugin("invalid", `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: { id: "invalid", apiVersion: 1 },
      activate({ config }) {
        return { signals: {
          "akuma.turn-started": () => appendFileSync(config.trace, "partial instance\\n"),
          "akuma.born": "not callable",
        } };
      },
    };
  `);
  const throwing = f.plugin("throwing", `
    export default {
      manifest: { id: "throwing", apiVersion: 1 },
      activate() { throw new Error("native activation failure"); },
    };
  `);
  mkdirSync(join(f.home, ".keiyaku"));
  writeFileSync(join(f.home, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {
    working: { package: "./missing-user-entry.mjs" },
    disabled: { package: "./missing-disabled-entry.mjs", enabled: false },
  } }));
  f.select({ working, invalid, throwing, missing: { package: "./missing.mjs" } });
  const world = await World.at(f.root);
  await emitPluginSignal({ world, reportDiagnostic: f.reportDiagnostic }, started);
  f.select({});
  await emitPluginSignal({ world, reportDiagnostic: f.reportDiagnostic }, started);
  assert.deepEqual(f.trace(), ["project:aku/example", "project:aku/example"]);
  assert.equal(f.diagnostics.length, 3, f.diagnostics.join("\n"));
  assert.ok(f.diagnostics.includes("plugin throwing activation: native activation failure"));
  assert.match(f.diagnostics.find((line) => line.includes("plugin missing")) ?? "", /activation:.*missing\.mjs/u);
  assert.match(f.diagnostics.find((line) => line.includes("plugin invalid")) ?? "", /activation:/u);
});

test("writable path grants refuse escape, management custody, and ambiguous names", async (t) => {
  const f = fixture(t);
  const outside = temporaryDirectory(t, "keiyaku-plugin-path-outside-");
  symlinkSync(outside, join(f.root, "linked"), process.platform === "win32" ? "junction" : "dir");
  const invalid = {
    traversal: [{ name: "state", path: "../escape" }],
    reserved: [{ name: "state", path: ".KEIYAKU/plugin" }],
    symlink: [{ name: "state", path: "linked/escape" }],
    duplicate: [{ name: "state", path: "one" }, { name: "state", path: "two" }],
  };
  const plugins = Object.fromEntries(Object.entries(invalid).map(([id, writablePaths]) => [id, f.plugin(id, `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: ${JSON.stringify({ id, writablePaths, apiVersion: 1 })},
      activate({ config }) { appendFileSync(config.trace, "invalid activation\\n"); return {}; },
    };
  `)]));
  f.select({ ...plugins, valid: f.plugin("valid", `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: { id: "valid", apiVersion: 1, writablePaths: [{ name: "state", path: ".observer" }] },
      activate(context) {
        appendFileSync(context.config.trace, context.writablePath("state") + "\\n");
        try { context.writablePath("undeclared"); }
        catch { appendFileSync(context.config.trace, "refused\\n"); }
        return {};
      },
    };
  `) });
  await (await f.runtime()).emit(started, f.reportDiagnostic);
  assert.deepEqual(f.trace(), [join(await World.at(f.root), ".observer"), "refused"]);
  assert.equal(existsSync(join(outside, "escape")), false);
  assert.equal(existsSync(join(f.root, ".observer")), true);
  for (const id of Object.keys(invalid)) {
    assert.ok(f.diagnostics.some((line) => line.startsWith(`plugin ${id} activation:`)), f.diagnostics.join("\n"));
  }
});

test("activation and handler deadlines do not block a healthy peer or admit a late import", async (t) => {
  const f = fixture(t);
  const importing = deferred();
  const resume = deferred();
  const gate = Symbol.for(f.root);
  Object.assign(globalThis, { [gate]: { importing, resume } });
  t.after(() => {
    resume.resolve();
    Reflect.deleteProperty(globalThis, gate);
  });
  f.select({
    blocked: f.plugin("blocked", `
      import { appendFileSync } from "node:fs";
      const { importing, resume } = globalThis[Symbol.for(${JSON.stringify(f.root)})];
      importing.resolve();
      await resume.promise;
      appendFileSync(${JSON.stringify(f.output)}, "import resumed\\n");
      export default {
        manifest: { id: "blocked", apiVersion: 1 },
        activate({ config }) { appendFileSync(config.trace, "late activation\\n"); return {}; },
      };
    `),
    hanging: f.plugin("hanging", `
      import { appendFileSync } from "node:fs";
      export default {
        manifest: { id: "hanging", apiVersion: 1 },
        async activate({ config }, activation) {
          const record = (text) => appendFileSync(config.trace, text + "\\n");
          record("activating");
          await new Promise((resolve) => setTimeout(resolve, 4000));
          return { signals: { "akuma.turn-started": (_signal, cancellation) => {
            record("handler started");
            return new Promise((_resolve, reject) => cancellation.addEventListener("abort", () => {
              record("handler cancelled:" + activation.aborted);
              reject(cancellation.reason);
            }, { once: true }));
          } } };
        },
      };
    `),
    peer: f.plugin("peer", recordingPlugin("peer", "ready")),
  });
  const tick = deadlineClock(t);
  const delivery = (await f.runtime()).emit(started, f.reportDiagnostic);
  await until(() => f.trace().includes("activating") && f.trace().includes("ready:aku/example"));
  await importing.promise;
  tick(4_000);
  await until(() => f.trace().includes("handler started"));
  tick(1_000);
  await delivery;
  resume.resolve();
  await until(() => f.trace().includes("import resumed"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(f.trace().includes("handler cancelled:false"), "handler used its own cancellation and the remaining lifetime");
  assert.ok(!f.trace().includes("late activation"));
  assert.ok(f.diagnostics.includes("plugin hanging signal: timed out after 5000ms"));
  assert.ok(f.diagnostics.includes("plugin blocked activation: timed out after 5000ms"));
});

test("wait deferrals release late acquisition once without overwriting the observation", async (t) => {
  const f = fixture(t);
  f.select({ waiting: f.plugin("waiting", `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: { id: "waiting", apiVersion: 1 },
      activate({ config }) {
        const record = (line) => appendFileSync(config.trace, line + "\\n");
        return { async waitDeferral({ akumaIds }) {
          record("opening:" + akumaIds.join(","));
          await new Promise((resolve) => setTimeout(resolve, 6000));
          return { close(signal) {
            record("close:" + signal.aborted);
            throw new Error("release failed");
          } };
        } };
      },
    };
  `) });
  const runtime = await f.runtime();
  const selected = { akumaIds: ["aku/one"] };
  const cancelled = AbortSignal.abort(new Error("cancelled before observation"));
  await assert.rejects(runtime.withWaitDeferrals(selected, cancelled, async () => assert.fail("pre-cancelled")),
    (error: unknown) => error === cancelled.reason);
  assert.deepEqual(f.trace(), []);

  const tick = deadlineClock(t);
  const result = runtime.withWaitDeferrals(selected, undefined, async () => "native result");
  selected.akumaIds.push("aku/later");
  await until(() => f.trace().length === 1);
  tick(5_000);
  assert.equal(await result, "native result");
  tick(1_000);
  await until(() => f.diagnostics.some((line) => line.includes("release failed")));
  assert.deepEqual(f.trace(), ["opening:aku/one", "close:false"]);
  assert.ok(f.diagnostics.includes("plugin waiting wait deferral: timed out after 5000ms"));
});

test("overlapping Wait deferrals own independent resources and keep native receivers", async (t) => {
  const f = fixture(t);
  f.select({ waiting: f.plugin("waiting", `
    import { appendFileSync } from "node:fs";
    const plugin = {
      manifest: { id: "waiting", apiVersion: 1 },
      activate({ config }) {
        if (this !== plugin) throw new Error("wrong plugin receiver");
        const record = (line) => appendFileSync(config.trace, line + "\\n");
        let next = 0;
        const instance = {
          waitDeferral(input) {
            if (this !== instance || !Object.isFrozen(input.akumaIds)) throw new Error("wrong wait input");
            const id = ++next;
            record("open:" + id + ":" + input.akumaIds[0]);
            const scope = { close(signal) {
              if (this !== scope || signal.aborted) throw new Error("wrong cleanup custody");
              record("close:" + id);
              throw new Error("cleanup failure");
            } };
            return scope;
          },
        };
        return instance;
      },
    };
    export default plugin;
  `) });
  const runtime = await f.runtime();
  const selected = { akumaIds: ["aku/one"] };
  const ready = deferred();
  const release = deferred();
  const outer = runtime.withWaitDeferrals(selected, undefined, async () => {
    ready.resolve();
    await release.promise;
    return "outer result";
  });
  const reason = new Error("inner observation failed");
  try {
    await Promise.race([ready.promise, outer.then(() => assert.fail("outer Wait already finished"))]);
    await assert.rejects(runtime.withWaitDeferrals(selected, undefined, async () => { throw reason; }),
      (error: unknown) => error === reason);
    assert.deepEqual(f.trace(), ["open:1:aku/one", "open:2:aku/one", "close:2"]);
  } finally {
    release.resolve();
    assert.equal(await outer, "outer result");
  }
  assert.deepEqual(f.trace(), ["open:1:aku/one", "open:2:aku/one", "close:2", "close:1"]);
  assert.equal(f.diagnostics.filter((line) => line.includes("cleanup failure")).length, 2);
});

test("caller cancellation preserves the reason and gives an acquired scope a fresh cleanup bound", async (t) => {
  const f = fixture(t);
  f.select({ waiting: f.plugin("waiting", `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: { id: "waiting", apiVersion: 1 },
      activate({ config }) {
        return { waitDeferral() {
          return { close(cleanup) {
            appendFileSync(config.trace, "closing:" + cleanup.aborted + "\\n");
            return new Promise((_resolve, reject) => cleanup.addEventListener("abort", () => {
              appendFileSync(config.trace, "cleanup expired\\n");
              reject(cleanup.reason);
            }, { once: true }));
          } };
        } };
      },
    };
  `) });
  const runtime = await f.runtime();
  const caller = new AbortController();
  const operating = deferred();
  const reason = new Error("cancelled in the action");
  const tick = deadlineClock(t);
  const result = runtime.withWaitDeferrals({ akumaIds: ["aku/one"] }, caller.signal, async () => {
    operating.resolve();
    return await new Promise<never>((_resolve, reject) => {
      caller.signal.addEventListener("abort", () => reject(caller.signal.reason), { once: true });
    });
  });
  const rejected = assert.rejects(result, (error: unknown) => error === reason);
  await Promise.race([operating.promise, rejected.then(() => assert.fail("Wait stopped before the action"))]);
  caller.abort(reason);
  await until(() => f.trace().includes("closing:false"));
  tick(5_000);
  await rejected;
  assert.deepEqual(f.trace(), ["closing:false", "cleanup expired"]);
  assert.deepEqual(f.diagnostics, ["plugin waiting wait deferral cleanup: timed out after 5000ms"]);
});

test("outcome signals run concurrently and deduplicate within one observation", async (t) => {
  const f = fixture(t);
  f.select({ observing: f.plugin("observing", `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: { id: "observing", apiVersion: 1 },
      activate({ config }) {
        return { signals: { "akuma.outcome-observed": (signal) => {
          appendFileSync(config.trace, signal.historyId + "\\n");
          return new Promise(() => {});
        } } };
      },
    };
  `) });
  const observe = outcomePluginObserver({ world: await World.at(f.root), reportDiagnostic: f.reportDiagnostic });
  const tick = deadlineClock(t);
  const pending = observe("aku/worker/00000001", ["turn/1", "turn/2", "turn/1"]);
  await until(() => f.trace().length >= 2);
  tick(5_000);
  await pending;
  await observe("aku/worker/00000001", ["turn/1"]);
  assert.deepEqual(f.trace().sort(), ["turn/1", "turn/2"]);
  assert.equal(f.diagnostics.length, 2);
});

test("a selected World package resolves its import export and isolates a thrown handler", async (t) => {
  const f = fixture(t);
  const packageRoot = join(f.root, "node_modules", "conditional-plugin");
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
    type: "module", exports: { import: "./import.js", require: "./require.cjs" },
  }));
  writeFileSync(join(packageRoot, "import.js"), `
    export default {
      manifest: { id: "conditional", apiVersion: 1 },
      activate() {
        const signals = { "akuma.turn-started"() {
          if (this !== signals) throw new Error("wrong handler receiver");
          throw new Error("handler fixture failure");
        } };
        return { signals };
      },
    };
  `);
  f.select({
    conditional: { package: "conditional-plugin" },
    peer: f.plugin("peer", recordingPlugin("peer", "called")),
  });
  await (await f.runtime()).emit(started);
  assert.deepEqual(f.trace(), ["called:aku/example"]);
  assert.deepEqual(f.diagnostics, ["plugin conditional signal: handler fixture failure"]);
});

function squarePackage(root: string, commandDirectory?: string) {
  const path = join(root, "node_modules", "@astrosheep", "square");
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "package.json"), JSON.stringify({
    name: "@astrosheep/square",
    version: "0.7.5",
    type: "module",
    exports: { "./keiyaku": { import: "./observer.js", require: "./invalid.cjs" } },
  }));
  if (commandDirectory !== undefined) {
    const bin = join(path, "square.js");
    writeFileSync(bin, "#!/usr/bin/env node\n", { mode: 0o755 });
    symlinkSync(bin, join(commandDirectory, "square"));
  }
  return join(path, "observer.js");
}

function squareObserver(path: string, tag: string): void {
  writeFileSync(path, `
    export default {
      manifest: { id: "square", apiVersion: 1 },
      activate() { return { signals: { "akuma.turn-started": () => console.log(${JSON.stringify(tag)}) } }; },
    };
  `);
}

test("default Square prefers the installed package and sees upgrades in subsequent processes", (t) => {
  const f = fixture(t);
  squareObserver(squarePackage(f.root), "world");
  const source = `
    import { pluginRuntime } from ${JSON.stringify(new URL("../src/plugin/runtime.js", import.meta.url).href)};
    import { World } from ${JSON.stringify(new URL("../src/world.js", import.meta.url).href)};
    const runtime = await pluginRuntime({ world: await World.at(${JSON.stringify(f.root)}) });
    await runtime.emit(${JSON.stringify(started)});
    console.log(process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length);
  `;
  const loader = import.meta.url.endsWith(".js") ? [] : ["--import", import.meta.resolve("tsx")];
  const runChild = () => execFileSync(process.execPath, [...loader, "--input-type=module", "--eval", source], {
    encoding: "utf8", timeout: 10_000,
  });
  assert.equal(runChild(), "world\n0\n");
  const installed = squarePackage(join(f.root, "installed"), f.bin);
  squareObserver(installed, "v1");
  assert.equal(runChild(), "v1\n0\n");
  squareObserver(installed, "v2");
  assert.equal(runChild(), "v2\n0\n");
});

for (const explicit of [false, true]) {
  test(`missing Square installation is ${explicit ? "diagnosed when selected" : "silent by default"}`, async (t) => {
    const f = fixture(t);
    if (explicit) f.select({ square: { package: "@astrosheep/square/keiyaku" } });
    const world = await World.at(f.root);
    const settings = await Settings.load({ cwd: world, home: join(f.home, ".keiyaku") });
    const runtime = await pluginRuntime({ world, settings, reportDiagnostic: f.reportDiagnostic });
    await runtime.emit(started, f.reportDiagnostic);
    if (explicit) {
      assert.equal(f.diagnostics.length, 1);
      assert.match(f.diagnostics[0]!, /plugin square activation:.*@astrosheep\/square/u);
    } else {
      assert.deepEqual(f.diagnostics, []);
    }
  });
}
