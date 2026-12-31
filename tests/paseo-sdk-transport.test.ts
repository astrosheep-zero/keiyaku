import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { appendFile, cp, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { appendActivity, beginTurn, bindTellsToTurn, endTurn, HeldAkumaLeash, readHeart, recordSurveillance, recordTellDeliveries } from "../src/akuma/heart/index.js";
import { translatePiEvent, type PiEventState } from "../src/akuma/providers/pi/events.js";
import { ToolObservations } from "../src/akuma/providers/tool-observations.js";
import type { AgentEvent } from "../src/akuma/provider.js";
import { soulFixture } from "./support/akuma-fixtures.js";
import { accepted, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import { deferred, temporaryDirectory, waitForCondition } from "./support/process.js";
import { createCountsHub, readKanshiBoard, readKanshiCounts } from "../plugins/paseo/plugin/server/kanshi.js";
import { kanshiBoardOutputSchema, type CountsEvent, type KanshiBoardData } from "../plugins/paseo/plugin/shared/kanshi-rpc.js";
import { historySchema, tellSchema, type History } from "../plugins/paseo/plugin/server/keiyaku.js";
import { Keis, Repo, type AkumaTellResult } from "../src/index.js";
import type { KanshiCountsReport, KanshiReport } from "../src/index.js";
import { createMirror } from "../plugins/paseo/plugin/server/mirror.js";
import { createSdkTransport } from "../plugins/paseo/plugin/server/sdk.js";
import type {
  KanshiCountsReport as PaseoCountsReport,
  KanshiReport as PaseoBoardReport,
  KeiyakuRepo,
} from "../plugins/paseo/plugin/server/sdk.js";
import { ProviderEventSchema, type ProviderConnection, type ProviderEvent,
  type ProviderRegistration } from "@getpaseo/plugin/server/provider";
import type { PluginServerContribution } from "@getpaseo/plugin/server";
import * as pluginRuntime from "@getpaseo/plugin";
import * as pluginServerRuntime from "@getpaseo/plugin/server";
import * as pluginProviderRuntime from "@getpaseo/plugin/server/provider";
import * as zod from "zod";

const at = "2026-10-16T00:00:00.000Z";
/**
 * The public package this suite proves the bridge against. The lane's own build
 * is the default; `KEIYAKU_PUBLIC_PACKAGE` points the same tests at a build that
 * already carries an accepted core, so the streaming path is exercised for real
 * instead of being assumed.
 */
const EXPLICIT_PUBLIC_PACKAGE = process.env.KEIYAKU_PUBLIC_PACKAGE;
const PUBLIC_PACKAGE = EXPLICIT_PUBLIC_PACKAGE ?? resolve(".");
const PUBLIC_ENTRY = join(PUBLIC_PACKAGE, "build/src/index.js");
const PUBLIC_CLI = join(PUBLIC_PACKAGE, "build/src/cli/index.js");
const PLUGIN_DIRECTORY = resolve("plugins/paseo/plugin");
const nodeRequire = createRequire(import.meta.url);

/**
 * The public package's own admission, read directly. Comparing it with what the
 * transport returns makes the boundary transparent to the producer's own values.
 */
type ProducerHandle = Pick<import("../src/index.js").Akuma, "stream" | "status">;
type Producer = { of(world: string): { akuma(akuId: string): ProducerHandle } };

async function producer(): Promise<Producer> {
  const sdk = await import(PUBLIC_ENTRY) as { Akumas: Producer };
  return sdk.Akumas;
}

async function producerWindow(root: string, akuId: string) {
  const iterator = (await producer()).of(root).akuma(akuId).stream()[Symbol.asyncIterator]();
  try {
    const result = await iterator.next();
    if (result.done) assert.fail("the installed producer must emit an initial window");
    return result.value;
  } finally {
    await iterator.return?.();
  }
}
/** The model configuration the public status itself admits, if any. */
async function producerModel(root: string, akuId: string): Promise<Readonly<{ provider?: string; model?: string; caller: unknown }>> {
  const { provider, model, birth } = await (await producer()).of(root).akuma(akuId).status();
  return { ...(provider === undefined ? {} : { provider }), ...(model === undefined ? {} : { model }), caller: birth.caller };
}

/** The host-supplied module surface Paseo's evaluator provides to a server bundle. */
function runtimeRequire(name: string): unknown {
  assert.notEqual(name, "@astrosheep/keiyaku", "the plugin must discover the installed SDK independently of host require");
  if (name === "@getpaseo/plugin") return pluginRuntime;
  if (name === "@getpaseo/plugin/server") return pluginServerRuntime;
  if (name === "@getpaseo/plugin/server/provider") return pluginProviderRuntime;
  if (name === "zod") return zod;
  return nodeRequire(name);
}

/** Evaluate one Paseo server bundle exactly as the plugin process does. */
function evaluate(bundle: string): Record<string, unknown> {
  const evaluateGlobal = (globalThis as unknown as { eval(code: string): unknown }).eval;
  const factory = evaluateGlobal(bundle) as (require: (name: string) => unknown) => Record<string, unknown>;
  return factory(runtimeRequire);
}

/**
 * Paseo's own plugin compiler ships with the installed consumer, not with this
 * repository: `@getpaseo/server` is a declared dependency of the forwarder
 * workspace only. Load it by path so this test skips instead of failing when
 * the consumer is absent, and never claims the compiler is portable.
 */
async function consumerToolchain(): Promise<Readonly<{
  compilePlugin(entries: { client: string | null; server: string | null }): Promise<{
    clientBundle: string | null; serverBundle: string | null;
  }>;
  evaluateBundle(bundle: string): PluginServerContribution;
}> | undefined> {
  try {
    const serverDirectory = dirname(nodeRequire.resolve("@getpaseo/server"));
    const [compiler, evaluator] = await Promise.all([
      import(pathToFileURL(join(serverDirectory, "plugins/compiler.js")).href),
      import(pathToFileURL(join(serverDirectory, "plugins/bundle-evaluator.js")).href),
    ]);
    return { compilePlugin: compiler.compilePlugin, evaluateBundle: evaluator.evaluateBundle };
  } catch {
    return undefined;
  }
}

/**
 * The producer's own native chain, not a fabricated final row: a Pi edit and a
 * bash completion are translated by the real adapter, persisted as Heart
 * activity, read back through the installed public package, and only then
 * mapped into Paseo details.
 */
test("a native Pi completion reaches a Paseo edit detail through the public projection", async (t) => {
  const value = await soulFixture("paseo-tool-output-");
  const leash = (await HeldAkumaLeash.try(value.allocated.paths))!;
  t.after(() => { leash.release(); value.close(); });
  await writeFile(join(value.root, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  await leash.birth(value.allocated.paths, value.soul);
  const body = await leash.recordBody(value.allocated.paths, { leashTakenAt: at });
  const started = await beginTurn(value.allocated.paths, { bodySequence: body.sequence, startedAt: at });
  const narrated: AgentEvent[] = [];
  const emit = (event: AgentEvent): void => void narrated.push(event);
  const pi: PiEventState = { answer: "", assistantSeen: false, tools: new ToolObservations(emit) };
  let tick = 0;
  const observe = async (event: AgentSessionEvent): Promise<void> => {
    translatePiEvent(event, pi, emit);
    for (const translated of narrated.splice(0)) {
      await appendActivity(value.allocated.paths, { turnSequence: started.sequence,
        at: new Date(Date.parse(at) + (tick += 1) * 1_000).toISOString(), event: translated });
    }
  };
  const patch = "@@ -1,2 +1,2 @@\n-const answer = 1;\n+const answer = 2;\n";
  await observe({ type: "tool_execution_start", toolCallId: "edit-1", toolName: "edit", args: { path: "src/a.ts" } });
  await observe({ type: "tool_execution_end", toolCallId: "edit-1", toolName: "edit", isError: false,
    result: { content: [{ type: "text", text: "edited src/a.ts" }], details: { patch } } });
  await observe({ type: "tool_execution_start", toolCallId: "run-1", toolName: "bash", args: { command: "npm test" } });
  await observe({ type: "tool_execution_end", toolCallId: "run-1", toolName: "bash", isError: false,
    result: { content: [{ type: "text", text: "3 passing\n" }] } });

  const root = await realpath(value.root);
  const history = historySchema.parse(await producerWindow(root, value.allocated.id));
  const events: ProviderEvent[] = [];
  const mirror = createMirror("session", (event) => { ProviderEventSchema.parse(event); events.push(event); });
  mirror.publish(history);
  const calls = events.flatMap((event) => event.type === "timeline.item" && event.item.type === "tool_call"
    ? [event.item] : []);
  assert.deepEqual(calls.map((call) => call.name), ["edit", "edit", "bash", "bash"]);
  assert.deepEqual(calls[1]?.detail, { type: "edit", filePath: "src/a.ts", unifiedDiff: patch },
    "the native completion's own patch is the edit detail");
  assert.deepEqual(calls[3]?.detail, { type: "shell", command: "npm test", output: "3 passing\n" },
    "the native completion's own output is the shell output, not its diagnostic");
});

const FAKE_SDK = `import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
const control = async () => { try { return JSON.parse(await readFile(new URL("./control.json", import.meta.url), "utf8")); } catch { return {}; } };
const empty = { rows: [], omitted: 0, hasEarlier: false, hasLater: false, historyLost: false, lowestRetained: null, highest: null };
const wait = (milliseconds, signal) => delay(milliseconds, undefined, { signal });
export const tellStarted = Promise.withResolvers();
export const streams = [];
export class Akuma {
  constructor(aku) { this.aku = aku; }

  async tell(text, options) {
    tellStarted.resolve(options.signal);
    const values = await control();
    // A non-cooperative Tell never settles on its own; close owns the outcome.
    if (values.tellPending === true) await new Promise(() => {});
    if (values.tellDelayMs !== undefined) await wait(values.tellDelayMs, options.signal);
    if (values.tellMismatch === true) return { kind: "told", akumaId: "aku/other/11111111", tellId: "tell/1" };
    return values.tell ?? { kind: "told", akumaId: this.aku, tellId: "tell/1" };
  }
  async kill() { return (await control()).evidence ?? "already-stopped"; }
  async status() { return (await control()).status ?? {}; }
  stream(options) {
    let opened = false;
    const observation = { signal: options.signal, returned: false };
    streams.push(observation);
    return { [Symbol.asyncIterator]: () => ({
      async next() {
        const values = await control();
        if (!opened) { opened = true; return { done: false, value: values.streamHistory ?? empty }; }
        await wait(values.streamDelayMs ?? 0, options.signal);
        if (values.streamDone === true) return { done: true, value: undefined };
        return { done: false, value: values.streamHistory ?? empty };
      },
      async return() { observation.returned = true; return { done: true, value: undefined }; },
    }) };
  }
}
export const Akumas = { of: (_world) => ({ akuma: (aku) => new Akuma(aku) }) };
export const Attribution = { of: () => ({ origin: () => null }) };
export const Repo = { async at() {
  if ((await control()).failure === "repo") throw new Error("repo failed");
  throw Object.assign(new Error("no repository"), { code: "no-git-world" });
} };
export const World = {
  async locate(cwd) {
    if ((await control()).failure === "locate") throw new Error("locate failed");
    return cwd;
  },
  async established() {
    if ((await control()).failure === "established") throw new Error("established failed");
    return true;
  },
};
export const Kanshi = { of: () => ({
  counts: async () => ({ contracts: 0, akuma: 3, debts: 0 }),
  board: async () => (await control()).board,
}) };
`;

async function fakeTransport(t: TestContext, options: Readonly<{ timeoutMs?: number }> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "paseo-sdk-fake-"));
  const entry = join(directory, "sdk.mjs");
  await writeFile(entry, FAKE_SDK);
  // A manifest beside the entry makes this directory the package root, so
  // discovery stops in one read instead of probing every ancestor.
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "@astrosheep/keiyaku", version: "0.0.0",
    type: "module", exports: { ".": "./sdk.mjs" } }));
  const observed = await import(pathToFileURL(entry).href) as {
    tellStarted: { promise: Promise<AbortSignal> };
    streams: { signal: AbortSignal; returned: boolean }[];
  };
  // Publishing control atomically keeps each SDK read on a complete value.
  const set = async (values: unknown) => {
    const target = join(directory, "control.json");
    await writeFile(`${target}.next`, JSON.stringify(values));
    await rename(`${target}.next`, target);
  };
  const transport = createSdkTransport({ entry, ...options });
  t.after(async () => { await transport.close(); await rm(directory, { recursive: true, force: true }); });
  return { transport, set, entry, tellStarted: observed.tellStarted.promise, streams: observed.streams };
}

test("Kanshi keeps missing workspaces subscribed and reports discovery failures until recovery", async t => {
  const { entry, set } = await fakeTransport(t);
  const root = dirname(entry);
  const previous = process.env.PATH;
  await symlink(entry, join(root, "keiyaku"));
  process.env.PATH = root;
  t.after(() => { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; });
  const cwd = join(root, "workspace");
  const absent = { present: false, contracts: 0, runningAkumas: 0, debts: 0 };
  assert.deepEqual(await readKanshiCounts(join(entry, "not-a-directory")), absent);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const hub = createCountsHub();
  t.after(() => hub.close());
  const events: CountsEvent[] = [];
  await hub.subscribe({ cwd }, { signal: t.signal, async push(event) { events.push(event); } });
  await waitForCondition("missing workspace observed", () => events.length > 0);
  assert.deepEqual(events.shift(), absent);
  const next = async () => {
    t.mock.timers.tick(10_000);
    await waitForCondition("next subscription count", () => events.length > 0);
    return events.shift();
  };
  await symlink(cwd, cwd);
  const unreadable = await next();
  assert.ok(unreadable && "error" in unreadable);
  assert.match(unreadable.error, /ELOOP/u);
  await rm(cwd);
  await mkdir(cwd);
  for (const failure of ["repo", "locate", "established"]) {
    await set({ failure });
    assert.deepEqual(await next(), { error: `${failure} failed` });
  }
  await set({});
  assert.deepEqual(await next(), { present: true, contracts: 0, runningAkumas: 3, debts: 0 });
  await t.test("board links preserve owner life outside the roster and do not infer missing life", async () => {
    const linked = "aku/test/12345678", unknown = "aku/test/11111111";
    await set({ board: {
      kind: "world", observedAt: at,
      contracts: { counts: { delivered: 0, undelivered: 2 }, rows: [
        { id: "kei/linked", akumas: [{ id: linked, life: "running" }] },
        { id: "kei/unknown", akumas: [{ id: unknown }] },
      ] },
      akumas: { rows: [{ id: unknown, life: "running" }], more: true, total: 2 },
      debts: { kind: "absent" },
    } });
    const board = kanshiBoardOutputSchema.parse(await readKanshiBoard(cwd));
    assert.deepEqual(board.contracts.rows.map(({ mark, akumas }) => ({ mark, akumas })), [
      { mark: "\u25cf", akumas: [{ label: linked, life: "running" }] },
      { mark: "?", akumas: [{ label: unknown }] },
    ]);
  });
});

test("count subscriptions keep lexical parents distinct from physical symlink parents", async t => {
  const root = await realpath(temporaryDirectory(t, "paseo-count-parent-"));
  const a = join(root, "a"), b = join(root, "b");
  await mkdir(a);
  await mkdir(join(b, "sub"), { recursive: true });
  await symlink(join(b, "sub"), join(a, "link"));
  const reads: string[] = [];
  const hub = createCountsHub(async cwd => {
    reads.push(cwd);
    return { present: true, contracts: 0, runningAkumas: cwd === a ? 1 : 2, debts: 0 };
  });
  t.after(() => hub.close());
  const left: CountsEvent[] = [], right: CountsEvent[] = [];
  await hub.subscribe({ cwd: a }, { signal: t.signal, async push(event) { left.push(event); } });
  await waitForCondition("first physical workspace", () => left.length > 0);
  await hub.subscribe({ cwd: `${a}/link/..` }, { signal: t.signal, async push(event) { right.push(event); } });
  await waitForCondition("second physical workspace", () => right.length > 0);
  assert.deepEqual(reads, [a, b]);
  assert.deepEqual(left, [{ present: true, contracts: 0, runningAkumas: 1, debts: 0 }]);
  assert.deepEqual(right, [{ present: true, contracts: 0, runningAkumas: 2, debts: 0 }]);
});

test("restored workspaces share one count read and one timer across path aliases", async t => {
  for (const recovery of ["early", "poll", "subscribe", "merge"]) await t.test(recovery, async t => {
    const root = await realpath(temporaryDirectory(t, "paseo-count-alias-"));
    await symlink(root, join(root, "alias"));
    const raw = join(root, "alias", "workspace");
    const canonical = join(root, "workspace");
    const gate = deferred();
    const reads: string[] = [];
    const timers = new Set<() => void>();
    t.mock.method(globalThis, "setInterval", (tick: () => void) => {
      // The initial lookup already saw ENOENT. Restore before the first poll.
      if (recovery === "early" && !timers.size) mkdirSync(canonical);
      timers.add(tick);
      return tick;
    });
    t.mock.method(globalThis, "clearInterval", (tick: () => void) => { timers.delete(tick); });
    const hub = createCountsHub(async cwd => {
      reads.push(cwd);
      await gate.promise;
      return { present: true, contracts: 0, runningAkumas: 1, debts: 0 };
    });
    t.after(() => hub.close());
    const a: CountsEvent[] = [], b: CountsEvent[] = [];
    const subscribe = (cwd: string, events: CountsEvent[]) =>
      hub.subscribe({ cwd }, { signal: t.signal, async push(event) { events.push(event); } });
    const releaseA = await subscribe(raw, a);
    if (recovery !== "early") {
      await waitForCondition("initial absence", () => a.length > 0 || reads.length > 0);
      assert.deepEqual(a.shift(), { present: false, contracts: 0, runningAkumas: 0, debts: 0 });
      assert.deepEqual(reads, []);
      await mkdir(canonical);
    }
    const originalTick = [...timers][0]!;
    if (recovery === "poll") originalTick();
    if (recovery === "early" || recovery === "poll")
      await waitForCondition("restored read started", () => reads.length > 0);
    const releaseB = await subscribe(recovery === "subscribe" ? raw : canonical, b);
    if (recovery === "merge") originalTick();
    await waitForCondition("one active producer", () => timers.size === 1 && reads.length > 0, { budgetMs: 2000 });
    assert.deepEqual(reads, [canonical]);
    gate.resolve();
    await waitForCondition("both subscribers received the same read", () => a.length === 1 && b.length === 1);
    assert.deepEqual(a, b);
    assert.deepEqual(b[0], { present: true, contracts: 0, runningAkumas: 1, debts: 0 });
    releaseB();
    assert.equal(timers.size, 1);
    releaseA();
    assert.equal(timers.size, 0);
  });
});

test("PATH discovery retries failed loads, names incompatible versions, and caches success", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-sdk-load-"));
  const previousPath = process.env.PATH;
  const transport = createSdkTransport();
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    await transport.close();
    await rm(directory, { recursive: true, force: true });
  });
  const install = async (version: string, source: string): Promise<void> => {
    const root = join(directory, version, "package with spaces");
    const bin = join(directory, version, "bin");
    await mkdir(root, { recursive: true });
    await mkdir(bin);
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "@astrosheep/keiyaku", version,
      exports: { ".": { import: "./sdk.mjs", default: "./not-the-entry.mjs" } }, main: "./not-the-main.mjs" }));
    await writeFile(join(root, "sdk.mjs"), source);
    await writeFile(join(root, "cli.mjs"), "");
    await symlink(join(root, "cli.mjs"), join(bin, "keiyaku"));
    process.env.PATH = bin;
  };
  const signal = new AbortController().signal;
  process.env.PATH = "";
  await assert.rejects(transport.status("/world", "aku/test/1", signal), /executable is not on PATH/u);
  await install("0.0.1", "export class Akuma { stream() {} }");
  await assert.rejects(transport.status("/world", "aku/test/1", signal), /version 0\.0\.1.*Akumas\.of/u);
  await install("0.0.2", "export const Akumas = { of() {} }; export class Akuma {}");
  await assert.rejects(transport.status("/world", "aku/test/1", signal), /version 0\.0\.2.*Akuma\.prototype\.stream/u);
  await install("1.0.0", FAKE_SDK);
  assert.deepEqual(await transport.status("/world", "aku/test/1", signal), {});
  process.env.PATH = "";
  assert.deepEqual(await transport.status("/world", "aku/test/1", signal), {}, "a successful load is retained for this plugin");
});

test("caller lookup reads installed Attribution and refuses an SDK without it", async (t) => {
  const entry = join(temporaryDirectory(t, "paseo-sdk-origin-"), "sdk.mjs");
  await writeFile(entry, `
    export class Akuma { stream() {} }
    export const Akumas = { of() { throw new Error("must not read status with Attribution"); } };
    export const Attribution = { of(world) { return { async origin(akuId) {
      if (akuId === "missing") return null;
      if (akuId === "unreadable") throw new Error("origin read failed");
      return { caller: { kind: "akuma", world, akumaId: akuId } };
    } }; } };
  `);
  const modern = createSdkTransport({ entry });
  t.after(() => modern.close());
  const world = "/world", akuId = "aku/child/12345678";
  assert.deepEqual(await modern.caller(world, akuId, t.signal), { kind: "akuma", world, akumaId: akuId });
  assert.equal(await modern.caller(world, "missing", t.signal), undefined);
  await assert.rejects(modern.caller(world, "unreadable", t.signal), /origin read failed/u);

  const unsupported = join(temporaryDirectory(t, "paseo-sdk-no-attribution-"), "sdk.mjs");
  await writeFile(unsupported, `
    export class Akuma { stream() {} }
    export const Akumas = { of() { return { akuma: () => ({ status: () => ({
      birth: { caller: { kind: "external", integration: "pi", id: "parent-session" } },
    }) }) }; } };
  `);
  const legacy = createSdkTransport({ entry: unsupported });
  t.after(() => legacy.close());
  await assert.rejects(legacy.caller(world, akuId, t.signal), /does not expose Attribution\.of/u);
});

test("a bounded stream opening never submits a subscription after cancellation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-sdk-opening-"));
  const entry = join(directory, "sdk.mjs");
  await writeFile(entry, `await new Promise((resolve) => setTimeout(resolve, 100));\n${FAKE_SDK}`);
  const transport = createSdkTransport({ entry, timeoutMs: 20 });
  t.after(async () => { await transport.close(); await rm(directory, { recursive: true, force: true }); });
  const stream = transport.stream("/world", "aku/test/1", new AbortController().signal)[Symbol.asyncIterator]();
  await assert.rejects(stream.next(), /timed out after 20ms; the observation was released/u);
  const sdk = await import(pathToFileURL(entry).href) as { streams: unknown[] };
  assert.deepEqual(sdk.streams, [], "late SDK setup cannot open the abandoned observation");
  assert.equal((await stream.next()).done, true);
  const next = transport.stream("/world", "aku/test/1", new AbortController().signal)[Symbol.asyncIterator]();
  assert.deepEqual(pulled(await next.next()), [], "the later caller can use the successfully loaded SDK");
  await next.return?.();
});

/** The sequences one pulled frame reports; a done result is never a frame. */
function pulled(result: IteratorResult<History>): number[] {
  assert.ok(!result.done, "the observation reported a frame");
  return result.value.rows.map((row) => row.sequence);
}
/** One complete bounded window, as the public stream reports each frame. */
const frame = (sequence: number): History => ({ rows: [{ kind: "said", sequence, turnSequence: 1, at, text: `frame ${sequence}` }],
  omitted: 0, hasEarlier: false, hasLater: false, historyLost: false, lowestRetained: sequence, highest: sequence });

test("SDK isolates bad records within trusted windows and continues to a real outcome", async (t) => {
  const { transport, set } = await fakeTransport(t);
  const raw = { ...frame(1), rows: [
    { kind: "turn", sequence: 1, bodySequence: 1, at },
    { kind: "call", sequence: 2, turnSequence: 1, at, text: "never expose" },
    { kind: "outcome", sequence: 3, at, turnSequence: 1, outcome: { kind: "answered", answer: 42, secret: "never expose" } },
  ], highest: 3 };
  await set({ streamHistory: raw });
  const stream = transport.stream("/world", "aku/test/1", new AbortController().signal)[Symbol.asyncIterator]();
  const first = await stream.next();
  assert.ok(!first.done);
  assert.deepEqual(first.value.rows.map((row) => row.kind), ["turn", "adapter-diagnostic", "adapter-diagnostic"]);
  assert.ok(!JSON.stringify(first.value).includes("never expose"));
  const events: ProviderEvent[] = [];
  const mirror = createMirror("isolation", (event) => { ProviderEventSchema.parse(event); events.push(event); });
  mirror.publish(first.value); mirror.publish(first.value);
  const notices = events.filter((event) => event.type === "timeline.item" && event.item.type === "notification");
  assert.equal(notices.length, 2);
  assert.ok(JSON.stringify(notices).length < 600 && !JSON.stringify(notices).includes("never expose"));
  assert.equal(events.filter((event) => event.type === "session.turn" && event.state !== "started").length, 0);
  await set({ streamHistory: { ...raw, highest: 4, rows: [...raw.rows,
    { kind: "outcome", sequence: 4, turnSequence: 1, at, outcome: { kind: "answered", answer: "done" } }] } });
  const next = await stream.next();
  assert.ok(!next.done);
  mirror.publish(next.value);
  assert.ok(events.some((event) => event.type === "session.turn" && event.turnId === "isolation:turn/1" && event.state === "completed"));
  assert.equal(events.filter((event) => event.type === "timeline.item" && event.item.type === "notification").length, 2);
  await stream.return?.();

  for (const invalid of [{ kind: "unknown", sequence: "2", at }, { kind: "unknown", sequence: 2, at: "invalid" },
    { sequence: 2, at }]) {
    await set({ streamHistory: { ...raw, rows: [invalid] } });
    const broken = transport.stream("/world", "aku/test/1", new AbortController().signal)[Symbol.asyncIterator]();
    await assert.rejects(broken.next());
  }
});

test("an SDK write with observed content becomes a native write preview", async (t) => {
  const { transport, set } = await fakeTransport(t);
  const content = "export const answer = 42;\n";
  await set({ streamHistory: { ...frame(1), highest: 2, rows: [...frame(1).rows, {
    kind: "tool", name: "write", toolId: "write-1", phase: "completed", sequence: 2, turnSequence: 1, at,
    call: { kind: "fileChange", changes: [{ op: "add", path: "answer.ts", content }] }, result: { status: "ok" },
  }] } });
  const stream = transport.stream("/world", "aku/test/1", new AbortController().signal)[Symbol.asyncIterator]();
  const result = await stream.next();
  assert.ok(!result.done);
  const events: ProviderEvent[] = [];
  createMirror("session", (event) => { ProviderEventSchema.parse(event); events.push(event); }).publish(result.value);
  const call = events.flatMap((event) => event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item] : []);
  assert.deepEqual(call.map(({ detail }) => detail), [{ type: "write", filePath: "answer.ts", content }]);
  await stream.return?.();
});

const AKU = "aku/test/11111111";
const RECEIPT = { kind: "told", akumaId: AKU, tellId: "tell/7" } as const;

test("a Tell receipt that does not name the submitted Akuma is an uncertain outcome", async (t) => {
  const { transport, set } = await fakeTransport(t);
  await set({ tellMismatch: true, tell: RECEIPT });
  await assert.rejects(transport.tell("/world", AKU, new AbortController().signal, "change direction"),
    /outcome is uncertain/u);
});

test("close aborts every owned request and subscription and refuses new work", async (t) => {
  const { transport, set, tellStarted, streams } = await fakeTransport(t);
  await set({ tellPending: true, streamHistory: frame(1), streamDelayMs: 5_000 });
  const inFlight = transport.tell("/world", AKU, new AbortController().signal, "change direction")
    .then(() => "resolved", (error: Error) => error.message);
  const requestSignal = await tellStarted;
  const stream = transport.stream("/world", "aku/test/1", new AbortController().signal)[Symbol.asyncIterator]();
  assert.deepEqual(pulled(await stream.next()), [1]);
  const idle = transport.stream("/world", "aku/other/1", new AbortController().signal)[Symbol.asyncIterator]();
  await idle.next();
  const inFlightFrame = stream.next().then(() => "resolved", (error: Error) => error.message);
  await transport.close();
  await transport.close();
  assert.equal(requestSignal.aborted, true);
  assert.equal(streams.length, 2);
  assert.ok(streams.every((observation) => observation.signal.aborted && observation.returned),
    "close releases readers even when they have no pull in flight");
  assert.match(await inFlight, /closed while the request was in flight; its outcome is uncertain/u);
  assert.match(await inFlightFrame, /closed while the request was in flight; the observation was released/u,
    "close settles the frame in flight as a released observation, not an uncertain request");
  assert.equal((await stream.next()).done, true, "a closed transport serves no further frame");
  assert.equal((await idle.next()).done, true);
  await assert.rejects(transport.stream("/world", "aku/test/1", new AbortController().signal)[Symbol.asyncIterator]().next(),
    /transport is closed/u);
  await assert.rejects(transport.tell("/world", AKU, new AbortController().signal, "change direction"),
    /transport is closed/u);
});

test("a subscription pulls one window at a time, opens on the current frame, and releases only its own observation", async (t) => {
  const { transport, set, streams } = await fakeTransport(t);
  const released = new AbortController();
  const sibling = new AbortController();
  t.after(() => { released.abort(); sibling.abort(); });
  await set({ streamHistory: frame(1) });
  const stream = transport.stream("/world", "aku/test/1", released.signal)[Symbol.asyncIterator]();
  assert.deepEqual(pulled(await stream.next()), [1],
    "the opening pull is the current window, exactly like the public stream's initial snapshot");
  await set({ streamHistory: frame(2) });
  assert.deepEqual(pulled(await stream.next()), [2], "each pull carries one complete window");

  // One frame at a time: a second pull while a frame is in flight is refused,
  // and the frame already in flight still settles.
  await set({ streamHistory: frame(3), streamDelayMs: 300 });
  const inFlight = stream.next();
  await assert.rejects(stream.next(), /already has a frame in flight/u,
    "a second pull is refused instead of putting two frames in flight");
  assert.deepEqual(pulled(await inFlight), [3], "the frame that was already in flight still settles");

  // A second observation is independent: releasing one settles only its own pull.
  const other = transport.stream("/world", "aku/other/1", sibling.signal)[Symbol.asyncIterator]();
  await set({ streamHistory: frame(4), streamDelayMs: 20 });
  assert.deepEqual(pulled(await other.next()), [4], "an unrelated subscription opens on its own subscription");
  const pending = stream.next();
  released.abort("observation released");
  await assert.rejects(pending, (error: unknown) => error instanceof Error && error.message === "observation released",
    "abandoning a subscription normalizes its non-Error reason and settles only its own pull");
  assert.equal((await stream.next()).done, true, "a released observation serves no further frame");
  assert.equal(streams[0]?.signal.aborted, true);
  assert.equal(streams[0]?.returned, true);
  assert.equal(streams[1]?.signal.aborted, false, "the sibling SDK subscription is not cancelled");
  await set({ status: { provider: "pi", cwd: "/akuma/worktree" } });
  assert.deepEqual(await transport.status("/world", "aku/test/1", new AbortController().signal),
    { provider: "pi", cwd: "/akuma/worktree" }, "ordinary requests proceed while an observation waits");
  await set({ streamHistory: frame(5) });
  assert.deepEqual(pulled(await other.next()), [5],
    "the unrelated subscription keeps pulling after its neighbour is released");
  const returning = assert.rejects(other.next(), /observation was released/u, "return releases a pull already in flight");
  await other.return?.();
  await returning;
  assert.equal(streams[1]?.signal.aborted, true);
  assert.equal(streams[1]?.returned, true);
  assert.equal((await other.next()).done, true);
});

test("an idle frame is never bounded by the ordinary request timeout", async (t) => {
  const { transport, set, entry } = await fakeTransport(t, { timeoutMs: 400 });
  // Entry discovery and cold module loading belong to startup, never to one
  // bounded request; prove readiness on its own generous clock first.
  const warm = createSdkTransport({ entry, timeoutMs: 5_000 });
  await set({});
  assert.deepEqual(await warm.status("/world", "aku/test/1", new AbortController().signal), {});
  await warm.close();
  await set({ streamHistory: frame(1) });
  const stream = transport.stream("/world", "aku/test/1", new AbortController().signal)[Symbol.asyncIterator]();
  assert.deepEqual(pulled(await stream.next()), [1], "opening the subscription is one bounded handshake");
  await set({ streamHistory: frame(2), streamDelayMs: 1_200, tellDelayMs: 1_200 });
  const idle = stream.next();
  await Promise.all([
    assert.rejects(transport.tell("/world", AKU, new AbortController().signal, "change direction"),
      /timed out after 400ms/u,
      "an ordinary request still carries its own bound"),
    idle.then((result) =>
      assert.deepEqual(pulled(result), [2],
        "waiting for the next change is the observation's job, never a bounded request")),
  ]);
});

/**
 * The real plugin bundle, compiled and evaluated exactly as the plugin process
 * loads it, with one appended export so this suite can reach the transport factory
 * the plugin wires in. It runs against the public package under test through
 * production PATH discovery: the transport finds that package's own declared
 * executable, never an injected entry. `undefined` only when the consumer's own
 * plugin compiler is unavailable.
 */
async function compiledConsumer(t: TestContext): Promise<Readonly<{
  events: ProviderEvent[];
  model: Readonly<{ provider?: string; model?: string }>;
  root: string;
  akuId: Parameters<typeof recordSurveillance>[1];
  paths: Parameters<typeof endTurn>[0];
  bodySequence: number;
  turnSequence: number;
  readBoard(cwd: string): Promise<KanshiBoardData>;
}> | undefined> {
  const consumer = await consumerToolchain();
  if (consumer === undefined) return undefined;
  const { compilePlugin, evaluateBundle } = consumer;
  const copied = join(await mkdtemp(join(tmpdir(), "paseo-plugin-copy-")), "plugin");
  t.after(() => rm(copied, { recursive: true, force: true }));
  await cp(PLUGIN_DIRECTORY, copied, { recursive: true });
  await symlink(dirname(dirname(nodeRequire.resolve("zod/package.json"))), join(copied, "node_modules"), "dir");
  await appendFile(join(copied, "index.server.ts"), "\nexport { createSdkTransport } from \"./server/sdk.js\";\n");
  const bundles = await compilePlugin({ client: null, server: join(copied, "index.server.ts") });
  assert.ok(bundles.serverBundle, "the plugin server entry compiles under Paseo's own compiler");
  const setup = evaluateBundle(bundles.serverBundle) as unknown as (server: unknown) => unknown;
  const exported = evaluate(bundles.serverBundle);
  assert.equal(typeof setup, "function");
  assert.equal(typeof exported.createSdkTransport, "function",
    "the new transport module survives Paseo's bundling, including its non-literal SDK import");

  const registrations: string[] = [];
  const hooks: string[] = [];
  const handlers: string[] = [];
  let boardHandler: ((input: { cwd: string }) => Promise<unknown>) | undefined;
  const providers: ProviderRegistration[] = [];
  let cleanup: (() => Promise<void>) | undefined;
  let connection: ProviderConnection | undefined;
  t.after(async () => { await connection?.close(); await cleanup?.(); });
  cleanup = (await setup({
    registerProvider(provider: ProviderRegistration) { registrations.push(provider.id); providers.push(provider); },
    handle(contract: { name: string }, run: (input: { cwd: string }) => Promise<unknown>) {
      handlers.push(contract.name);
      if (contract.name === "keiyaku.kanshi.board") boardHandler = run;
    },
    addHook(name: string) { hooks.push(name); return () => {}; },
    registerSettings() { throw new Error("the bridge registers no settings"); },
    registerUsageSource() { throw new Error("the bridge registers no usage source"); },
    before(name: string) { hooks.push(`before:${name}`); return () => {}; },
    on(name: string) { hooks.push(`on:${name}`); return () => {}; },
  })) as (() => Promise<void>) | undefined;
  assert.deepEqual(registrations, ["keiyaku"]);
  assert.deepEqual(hooks, ["agent.open.before", "agent.create.before", "before:agent.create", "before:agent.session_open", "on:agent.archived", "on:agent.closed"]);
  assert.deepEqual(handlers, ["refresh", "attach", "keiyaku.kanshi.counts", "keiyaku.kanshi.board", "keiyaku.kanshi.counts.watch"]);
  assert.equal(typeof cleanup, "function");
  assert.equal(providers.length, 1);

  const value = await soulFixture("paseo-sdk-evaluated-");
  const leash = (await HeldAkumaLeash.try(value.allocated.paths))!;
  t.after(() => { leash.release(); value.close(); });
  await writeFile(join(value.root, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  await leash.birth(value.allocated.paths, value.soul, undefined, "observer");
  const body = await leash.recordBody(value.allocated.paths, { leashTakenAt: at });
  const started = await beginTurn(value.allocated.paths, { bodySequence: body.sequence, startedAt: at });
  await appendActivity(value.allocated.paths, { turnSequence: started.sequence, at,
    event: { type: "thought", text: "checking the real core" } });
  await appendActivity(value.allocated.paths, { turnSequence: started.sequence, at,
    event: { type: "tool", phase: "started", id: "shell", name: "bash", call: { kind: "run", command: "printf hello" } } });

  // Production discovery: the plugin passes no entry. The transport locates the
  // public package through the `keiyaku` executable on PATH, then through that
  // package's own declared public entry.
  const pathDirectory = await mkdtemp(join(tmpdir(), "paseo-sdk-path-"));
  const bin = join(pathDirectory, "bin");
  await mkdir(bin);
  await symlink(PUBLIC_CLI, join(bin, "keiyaku"));
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
  t.after(() => { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    return rm(pathDirectory, { recursive: true, force: true }); });

  connection = await providers[0]!.connect({ versions: [1], capabilities: ["session.persistence", "prompt.message"] });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({ type: "session.open", requestId: "open", sessionId: "session", history: "replay",
    config: { cwd: value.root, env: {}, mcpServers: {}, settings: {}, persist: true,
      providerOptions: { world: value.root, akuId: value.allocated.id } } });
  return {
    events, model: await producerModel(value.root, value.allocated.id),
    root: await realpath(value.root), akuId: value.allocated.id, paths: value.allocated.paths,
    bodySequence: body.sequence, turnSequence: started.sequence,
    async readBoard(cwd) {
      assert.ok(boardHandler);
      return kanshiBoardOutputSchema.parse(await boardHandler({ cwd }));
    },
  };
}

// Instantiation checks the native values in the producer-to-consumer direction.
function assertKanshiSdkTypes<
  _Counts extends PaseoCountsReport,
  _Board extends PaseoBoardReport,
  _Repo extends KeiyakuRepo,
>(): void {}

test("the evaluated bundle mirrors a real Akuma through the public streaming surface", async (t) => {
  assertKanshiSdkTypes<KanshiCountsReport, KanshiReport, Repo>();
  const consumer = await compiledConsumer(t);
  if (consumer === undefined) {
    t.skip("@getpaseo/server is not installed: the consumer's own plugin compiler is unavailable");
    return;
  }
  const { events, turnSequence } = consumer;
  type Item = { type: string; id?: string; callId?: string; status?: string; text?: string; message?: string; level?: string };
  const items = (): Item[] => events.flatMap((event) => event.type === "timeline.item" ? [event.item as Item] : []);
  const until = async (predicate: () => boolean): Promise<void> => {
    const deadline = Date.now() + 15_000;
    while (!predicate() && Date.now() < deadline) await new Promise((settle) => setTimeout(settle, 25));
  };

  assert.deepEqual(events.filter((event) => event.type === "session.turn").map((event) => event.state), ["started"],
    "the evaluated bundle publishes the real open Turn the real core reports, not a fixture");
  assert.ok(items().some((item) => item.type === "reasoning" && item.text === "checking the real core"),
    "a mid-turn record crosses the real transport boundary and Paseo's own bundling of it");
  assert.equal(items().some((item) => item.message !== undefined && /read surface unavailable/u.test(item.message)), false,
    "a package that declares the streaming surface mirrors through it instead of reporting it unavailable");
  assert.equal(events.filter((event) => event.type === "session.ready").length, 1);
  assert.deepEqual(items().filter((item) => item.id === "keiyaku:surveillance/1"), [
    { type: "notification", id: "keiyaku:surveillance/1", level: "info", message: "Surveilled: observer" },
  ]);
  assert.equal(await recordSurveillance(consumer.paths, consumer.akuId, "observer", true), "recorded");
  await until(() => items().some((item) => item.message === "Unsurveilled: observer"));
  const surveillance = items().filter((item) => item.id?.startsWith("keiyaku:surveillance/"));
  assert.equal(surveillance.length, 2);
  assert.equal(surveillance[1]?.level, "info");
  assert.equal(surveillance[1]?.message, "Unsurveilled: observer");
  assert.equal(items().filter((item) => item.message?.startsWith("Observation incomplete")).length, 0);
  assert.deepEqual(events.filter((event) => event.type === "session.turn").map((event) => event.state), ["started"]);

  // The producer's own tool identity, asserted live: the open start is already
  // one native item named by that identity, and its witnessed completion updates
  // the same item instead of adding an unpaired record beside a notice.
  const callId = `tool/${turnSequence}/shell`;
  const tools = (): [string | undefined, string | undefined][] => items()
    .filter((item) => item.type === "tool_call").map((item) => [item.callId, item.status]);
  assert.deepEqual(tools(), [[callId, "running"]],
    "the open tool is one native item carrying the producer's own identity, not an observation notice");
  await appendActivity(consumer.paths, { turnSequence, at, event: { type: "tool", phase: "completed", id: "shell",
    name: "bash", call: { kind: "run", command: "printf hello" },
    result: { status: "ok", message: "hello", exitCode: 0 } } });
  await until(() => tools().some(([, status]) => status === "completed"));
  assert.deepEqual(tools(), [[callId, "running"], [callId, "completed"]],
    "the completion updates that one item rather than pairing by names, arguments or timestamps");

  // The producer keeps separate rows; the bundle only deduplicates their presentation.
  await appendActivity(consumer.paths, { turnSequence, at, event: { type: "assistant", text: "the final line" } });
  const spoken = () => items().filter((item) => item.type === "assistant_message" && item.text === "the final line");
  await until(() => spoken().length > 0);
  const liveId = spoken()[0]?.id;
  assert.match(liveId ?? "", /^keiyaku:said\//u, "speech arrives under its own identity");
  const settled = () => events.filter((event) => event.type === "session.turn" && event.state === "completed").length;
  await endTurn(consumer.paths, { turnSequence, completedAt: at,
    outcome: { kind: "answered", answer: "the final line", session: { sessionId: "paseo-sdk-evaluated" } } });
  await until(() => settled() === 1);
  assert.equal(settled(), 1);
  assert.deepEqual(spoken().map((item) => item.id), [liveId], "identical final speech is displayed only once");

  // One observation for the session's whole life, idle included: sealing this
  // Turn and starting a later one must arrive through that same subscription,
  // with no interval, timer or reopen.
  const later = await beginTurn(consumer.paths, { bodySequence: consumer.bodySequence, startedAt: at });
  const started = () => events.filter((event) => event.type === "session.turn" && event.state === "started").length;
  await until(() => started() === 2);
  assert.equal(started(), 2,
    `a later Turn (${later.sequence}) after an idle stretch arrives through the same observation, never a timer`);

  await t.test("the Kanshi board shows the actual approval and its clipping", async () => {
    await appendActivity(consumer.paths, { turnSequence: later.sequence, at, event: {
      type: "permission",
      requests: [
        { id: "1", tool: "write", action: "edit files", resources: ["src/one.ts", "src/two.ts"] },
        { id: "2", action: "read secret", resources: ["config.env"] },
        { id: "3", tool: "bash", action: "run tests", resources: [] },
        { id: "4", action: "run formatter", resources: [] },
      ],
      truncated: true,
    } });
    const notice = () => items().find((item) => item.id?.startsWith("keiyaku:permission/"));
    await until(() => notice() !== undefined);
    assert.equal(notice()?.level, "warning");
    assert.match(notice()?.message ?? "", /^Awaiting approval: edit files \u00b7 write \u00b7 src\/one\.ts/u);
    assert.ok(!items().some((item) => item.message?.startsWith("Observation incomplete")));
    const board = await consumer.readBoard(consumer.root);
    assert.deepEqual(board.akumas.rows.find(({ id }) => id === consumer.akuId)?.awaitingApproval, [
      "write: edit files (src/one.ts, src/two.ts)", "read secret (config.env)", "bash: run tests (clipped)",
    ]);
  });

  await appendActivity(consumer.paths, { turnSequence: later.sequence, at, event: { type: "assistant", text: "progress" } });
  await endTurn(consumer.paths, { turnSequence: later.sequence, completedAt: at,
    outcome: { kind: "answered", answer: "distinct answer", session: { sessionId: "paseo-sdk-evaluated" } } });
  await until(() => settled() === 2);
  assert.equal(settled(), 2);
  assert.deepEqual(items().filter((item) => item.type === "assistant_message").map(({ text }) => text),
    ["the final line", "progress", "distinct answer"]);

  await t.test("the Kanshi board keeps non-active prerequisites copyable as canonical IDs", async () => {
    const repository = repositoryWithMain();
    const keis = Keis.of(await Repo.at(repository.path));
    const bind = async (title: string, after: NonNullable<Parameters<typeof keis.bind>[0]["after"]> = []) =>
      accepted(await keis.bind({ terms: contractMarkdown(title, {
        Intent: "Present the board", Design: "Project the SDK facts", Region: "src/**",
      }), gates: [], after }));
    const active = await bind("Active prerequisite");
    const abandoned = await bind("Abandoned prerequisite");
    const dependent = await bind("Dependent contract", [active.contractId, abandoned.contractId]);
    accepted(await abandoned.kei.abandon());

    const board = await consumer.readBoard(repository.path);
    assert.deepEqual(board.contracts.rows.find(({ id }) => id === dependent.contractId)?.needs, [
      { id: active.contractId, state: "active" },
      { id: abandoned.contractId, state: "abandoned" },
    ]);
  });
});

test("the installed SDK admits one Tell before submission and correlates its later typed evidence", async (t) => {
  const value = await soulFixture("paseo-sdk-tell-");
  const leash = (await HeldAkumaLeash.try(value.allocated.paths))!;
  let released = false;
  const release = () => { if (!released) { released = true; leash.release(); } };
  const transport = createSdkTransport({ entry: PUBLIC_ENTRY });
  t.after(async () => { await transport.close(); release(); value.close(); });
  await writeFile(join(value.root, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  await leash.birth(value.allocated.paths, value.soul);
  const { paths } = value.allocated;
  const body = await leash.recordBody(paths, { leashTakenAt: at });
  const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: at });
  const root = await realpath(value.root);

  const admitted = await transport.tell(root, value.allocated.id, t.signal, "change direction");
  const pending = (await readHeart(paths)).pending;
  assert.equal(pending.length, 1);
  const tellId = pending[0]!.id;
  assert.deepEqual(admitted, { kind: "told", akumaId: value.allocated.id, tellId });
  const coreTellFitsMirror: [AkumaTellResult] extends [zod.output<typeof tellSchema>] ? true : false = true;
  assert.ok(coreTellFitsMirror);
  assert.deepEqual(tellSchema.parse(admitted), admitted);

  const stream = transport.stream(root, value.allocated.id, t.signal)[Symbol.asyncIterator]();
  try {
    const frame = await stream.next();
    assert.ok(!frame.done);
    const recorded = frame.value.rows.find((row) => row.kind === "tell");
    assert.ok(recorded?.kind === "tell");
    assert.equal(recorded.tellId, admitted.tellId);
    assert.equal(recorded.state, "pending");
    assert.deepEqual(recorded.deliveries, []);

    await bindTellsToTurn(paths, { turnSequence: turn.sequence, tellIds: [tellId], boundAt: at });
    await recordTellDeliveries(paths, [{ tellId, turnSequence: turn.sequence, route: "live", receipt: "required", fence: "test-live", deliveredAt: at }]);
    for (;;) {
      const later = await stream.next();
      assert.ok(!later.done, "the same stream observes later evidence");
      const delivered = later.value.rows.filter((row) => row.kind === "tell");
      assert.equal(delivered.length, 1, "the transport never replays the input");
      const evidence = delivered[0];
      assert.ok(evidence?.kind === "tell");
      assert.equal(evidence.tellId, admitted.tellId);
      if (evidence.deliveries.length === 0) continue;
      assert.deepEqual(evidence.deliveries, [{ deliveredAt: at, route: "live", turnSequence: turn.sequence }]);
      assert.equal(evidence.text, "change direction");
      assert.equal(evidence.state, "pending", "submission alone does not invent the stronger provider receipt");
      break;
    }
  } finally { await stream.return?.(); }
});
