import { deferred as promiseBarrier } from "./support/process.js";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import * as sdk from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { registerKeiyakuExtension as keiyakuExtension } from "../src/pi/index.js";
import { createPiProvider, type PiSdk } from "../src/akuma/providers/pi/index.js";
import { harnessOwner } from "@astrosheep/square";
import { World } from "../src/world.js";
import { recordSurveillance } from "../src/akuma/heart/index.js";
import { bornBody } from "./support/akuma-fixtures.js";
import { temporaryDirectory } from "./support/process.js";

async function extensionSdk(
  root: string,
  fixture: ExtensionFactory,
  eventBus = sdk.createEventBus(),
): Promise<PiSdk> {
  const modelRuntime = await sdk.ModelRuntime.create({
    credentials: {
      read: async () => undefined,
      list: async () => [],
      modify: async () => {
        throw new Error("fixture must not modify credentials");
      },
      delete: async () => {
        throw new Error("fixture must not delete credentials");
      },
    },
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  return {
    ...sdk,
    createEventBus: () => eventBus,
    getAgentDir: () => root,
    SessionManager: {
      create: (cwd: string) => sdk.SessionManager.create(cwd, join(root, "sessions")),
      open: sdk.SessionManager.open,
    } as typeof sdk.SessionManager,
    createAgentSessionServices: async (options) =>
      await sdk.createAgentSessionServices({
        ...options,
        modelRuntime,
        settingsManager: sdk.SettingsManager.inMemory({}),
        resourceLoaderOptions: {
          ...options.resourceLoaderOptions,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: [...(options.resourceLoaderOptions?.extensionFactories ?? []), keiyakuExtension, fixture],
        },
      }),
  };
}

test("Pi starts extensions and discovers resources before fresh and resumed input", { timeout: 20_000 }, async (t) => {
  const root = temporaryDirectory(t, "keiyaku-pi-extension-order-");
  const skill = join(root, "skill");
  mkdirSync(skill);
  writeFileSync(join(skill, "SKILL.md"), "---\nname: bind-fixture\ndescription: Binding fixture\n---\nFixture\n");
  const calls: string[] = [];
  let sessionFile: string | undefined;
  let context: ExtensionContext | undefined;
  let activeTools: string[] = [];
  let availableTools: string[] = [];
  const ready = promiseBarrier();
  const release = promiseBarrier();
  const eventBus = sdk.createEventBus();
  const nativeSdk = await extensionSdk(root, (pi) => {
    pi.on("session_start", async (_event, ctx) => {
      context = ctx;
      sessionFile = ctx.sessionManager.getSessionFile();
      calls.push("start");
      ready.resolve();
      await release.promise;
    });
    pi.on("resources_discover", () => {
      calls.push("resources");
      return { skillPaths: [skill] };
    });
    pi.on("input", () => {
      calls.push("input");
      activeTools = pi.getActiveTools();
      availableTools = pi.getAllTools().map(({ name }) => name);
      return { action: "handled" };
    });
    pi.on("session_shutdown", () => { calls.push("shutdown"); });
  }, eventBus);
  const provider = createPiProvider({ name: "pi", kind: "pi" }, async () => nativeSdk);
  const actor = { world: root, akuId: "aku/pi/1234abcd" };
  const requestActor = () => {
    let received: unknown;
    eventBus.emit("keiyaku:actor:request", { reply: (pair: unknown) => { received = pair; } });
    return received;
  };
  const input = {
    launchTells: [{ id: "launch", text: "work" }],
    cwd: root,
    options: {},
    execution: { world: actor.world, akumaId: actor.akuId },
    signal: t.signal,
  };
  for (const resume of [false, true]) {
    calls.length = 0;
    if (resume) assert.ok(sessionFile);
    const attempt = resume
      ? provider.resume!({ ...input, session: { kind: "resume", coordinate: { sessionFile: sessionFile! } } })
      : provider.start({ ...input, session: { kind: "fresh" } });
    try {
      if (!resume) {
        await Promise.race([ready.promise, attempt.result.then(() => assert.fail("started without extension binding"))]);
        assert.deepEqual(calls, ["start"]);
        assert.deepEqual(requestActor(), actor);
        release.resolve();
      }
      await (await attempt.result).completion;
      await attempt.closed;
      assert.throws(() => context!.cwd, /stale/u);
      assert.equal(requestActor(), undefined);
      assert.deepEqual(calls, ["start", "resources", "input", "shutdown"]);
      assert.ok(activeTools.includes("codemode"));
      assert.ok(availableTools.includes("keiyaku_spawn"));
    } finally {
      release.resolve();
      await attempt.forceDispose();
    }
  }
});

test("cancellation waits for in-flight binding to retire without letting input run", { timeout: 20_000 }, async (t) => {
  const root = temporaryDirectory(t, "keiyaku-pi-extension-abort-");
  const binding = promiseBarrier();
  const entered = promiseBarrier();
  const controller = new AbortController();
  const eventBus = sdk.createEventBus();
  let context: ExtensionContext | undefined;
  let inputs = 0;
  let shutdowns = 0;
  let probes = 0;
  const nativeSdk = await extensionSdk(root, (pi) => {
    pi.events.on("binding-probe", () => { probes += 1; });
    pi.on("session_start", (_event, ctx) => { context = ctx; });
    pi.on("resources_discover", async () => {
      entered.resolve();
      await binding.promise;
      return {};
    });
    pi.on("input", () => {
      inputs += 1;
      return { action: "handled" };
    });
    pi.on("session_shutdown", () => { shutdowns += 1; });
  }, eventBus);
  const provider = createPiProvider(undefined, async () => nativeSdk);
  const attempt = provider.start({
    launchTells: [{ id: "launch", text: "work" }],
    cwd: root,
    options: {},
    signal: AbortSignal.any([t.signal, controller.signal]),
    session: { kind: "fresh" },
  });
  try {
    await Promise.race([entered.promise, attempt.result.then(() => assert.fail("skipped resource discovery"))]);
    const rejected = assert.rejects(attempt.result, /cancel during binding|provider attempt retired/u);
    controller.abort(new Error("cancel during binding"));
    await rejected;
    assert.equal(shutdowns, 0, "binding owns its cleanup until the in-flight hook returns");
    binding.resolve();
    await attempt.closed;
    assert.equal(shutdowns, 1);
    assert.equal(inputs, 0);
    assert.throws(() => context!.cwd, /stale/u);
    eventBus.emit("binding-probe", undefined);
    assert.equal(probes, 0);
  } finally {
    binding.resolve();
    await attempt.forceDispose();
  }
});

test("Pi closure reports extension shutdown failure but still disposes native state", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-pi-shutdown-failure-");
  let shutdowns = 0;
  let native: sdk.AgentSession | undefined;
  const nativeSdk = await extensionSdk(root, (pi) => {
    pi.on("input", () => ({ action: "handled" }));
    pi.on("session_shutdown", () => {
      shutdowns++;
      throw new Error("shutdown fixture failure");
    });
  }, sdk.createEventBus());
  const createSession = nativeSdk.createAgentSessionFromServices;
  const provider = createPiProvider(undefined, async () => ({
    ...nativeSdk,
    createAgentSessionFromServices: async (options) => {
      const created = await createSession(options);
      native = created.session;
      return created;
    },
  }));
  const attempt = provider.start({
    launchTells: [{ id: "launch", text: "work" }],
    cwd: root,
    options: {},
    signal: new AbortController().signal,
    session: { kind: "fresh" },
  });
  const drive = await attempt.result;
  await drive.completion;
  await assert.rejects(attempt.closed, /shutdown fixture failure/u);
  assert.throws(() => native!.resourceLoader.getExtensions().runtime.assertActive(), /stale/u);
  await assert.rejects(attempt.forceDispose(), /shutdown fixture failure/u);
  assert.equal(shutdowns, 1);
});

type CommandHandler = (args: string, context: ExtensionContext) => Promise<void>;
type Overlay = Readonly<{ handleInput(data: string): void; render(width: number): string[] }>;

test("Pi board uses the current session for surveillance and skips non-UI calls", async (t) => {
  let command: CommandHandler | undefined;
  keiyakuExtension({
    on() {},
    registerTool() {},
    registerCommand(name: string, options: { handler: CommandHandler }) {
      assert.equal(name, "keiyaku");
      command = options.handler;
    },
  } as unknown as ExtensionAPI);
  assert.ok(command);
  const cwd = await World.at(temporaryDirectory(t, "keiyaku-pi-board-"));
  const { allocated, holder } = await bornBody(cwd, "fa11ab1e", "2026-08-08T00:00:00.000Z");
  t.after(() => holder.release());
  await recordSurveillance(allocated.paths, allocated.id, harnessOwner({ channel: "pi", session: "watcher" }), false);
  const displays: string[] = [];
  let session = "watcher";
  const ctx = {
    cwd, hasUI: true,
    sessionManager: { getSessionId: () => session },
    ui: {
      async custom(factory: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => Overlay) {
        const overlay = factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_role: string, value: string) => value }, undefined, () => {});
        displays.push(overlay.render(180).join("\n"));
        overlay.handleInput("\r");
      },
    },
  } as unknown as ExtensionContext;
  await command("", ctx);
  session = "other";
  await command("", ctx);
  await command("", { ...ctx, hasUI: false });
  assert.equal(displays.length, 2);
  assert.match(displays[0]!, /running\n\s+watching\b/u);
  assert.doesNotMatch(displays[1]!, /watching/u);

  const gitPath = process.env.KEIYAKU_GIT_PATH;
  process.env.KEIYAKU_GIT_PATH = join(cwd, "missing-git");
  try {
    await command("", ctx);
    assert.match(displays[2]!, /status unavailable/u);
  } finally {
    if (gitPath === undefined) delete process.env.KEIYAKU_GIT_PATH;
    else process.env.KEIYAKU_GIT_PATH = gitPath;
  }
});

test("Pi provider config forwards extensionFlags to extensions and rejects invalid or unknown flags", { timeout: 20_000 }, async (t) => {
  assert.throws(
    () => createPiProvider({ name: "pi-bad", kind: "pi", config: { unknown: true } }),
    /Pi provider config/u,
  );
  assert.throws(
    () => createPiProvider({ name: "pi-bad", kind: "pi", config: { extensionFlags: { "default-service-tier": false } } }),
    /Pi provider config/u,
  );
  assert.throws(
    () => createPiProvider({ name: "pi-bad", kind: "pi", config: { extensionFlags: { " ": "fast" } } }),
    /Pi provider config/u,
  );

  const root = temporaryDirectory(t, "keiyaku-pi-extension-flags-");
  let observedTier: unknown;
  let observedBool: unknown;
  const nativeSdk = await extensionSdk(root, (pi) => {
    pi.registerFlag("default-service-tier", { description: "tier", type: "string" });
    pi.registerFlag("fast-bool", { description: "bool", type: "boolean" });
    pi.on("input", () => {
      observedTier = pi.getFlag("default-service-tier");
      observedBool = pi.getFlag("fast-bool");
      return { action: "handled" };
    });
  });

  const provider = createPiProvider(
    { name: "pi-fast", kind: "pi", config: { extensionFlags: { "default-service-tier": "fast", "fast-bool": true } } },
    async () => nativeSdk,
  );
  const attempt = provider.start({
    launchTells: [{ id: "launch", text: "work" }],
    cwd: root,
    options: {},
    signal: t.signal,
    session: { kind: "fresh" },
  });
  try {
    await (await attempt.result).completion;
    await attempt.closed;
    assert.equal(observedTier, "fast");
    assert.equal(observedBool, true);
  } finally {
    await attempt.forceDispose();
  }

  const unknownProvider = createPiProvider(
    { name: "pi-typo", kind: "pi", config: { extensionFlags: { "missing-flag": "fast" } } },
    async () => nativeSdk,
  );
  const badAttempt = unknownProvider.start({
    launchTells: [{ id: "launch", text: "work" }],
    cwd: root,
    options: {},
    signal: t.signal,
    session: { kind: "fresh" },
  });
  await assert.rejects(badAttempt.result, /Pi provider config extensionFlags failed: Unknown option: --missing-flag/u);
  await badAttempt.closed;
});
