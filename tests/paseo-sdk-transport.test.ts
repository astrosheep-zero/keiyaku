import assert from "node:assert/strict";
import fs, { mkdirSync, type FSWatcher } from "node:fs";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { appendActivity, beginTurn, bindTellsToTurn, endTurn, HeldAkumaLeash, readHeart, readTell, recordSurveillance, recordTellDeliveries } from "../src/akuma/heart/index.js";
import { translatePiEvent, type PiEventState } from "../src/akuma/providers/pi/events.js";
import { ToolObservations } from "../src/akuma/providers/tool-observations.js";
import type { AgentEvent } from "../src/akuma/provider.js";
import { soulFixture } from "./support/akuma-fixtures.js";
import { accepted, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import { deferred, temporaryDirectory, waitForCondition } from "./support/process.js";
import { createCountsHub, readKanshiBoard, readKanshiCounts } from "../plugins/paseo/plugin/server/kanshi.js";
import type { projectKanshiBoardData as bundledProjector } from "../plugins/paseo/plugin/server/kanshi-board.d.ts";
import type { projectKanshiBoardData as sourceProjector } from "../src/cli/render/kanshi-board-data.js";
import { kanshiBoardOutputSchema, type CountsEvent, type KanshiBoardData } from "../plugins/paseo/plugin/shared/kanshi-rpc.js";
import { tellSchema, type History } from "../plugins/paseo/plugin/server/keiyaku.js";
import { Keis, Repo, type Akumas, type AkumaTellOptions, type AkumaTellResult, type KanshiCountsReport, type KanshiReport } from "../src/index.js";
import type { Tell } from "../plugins/paseo/plugin/server/message.js";
import { createMirror } from "../plugins/paseo/plugin/server/mirror.js";
import { createSdkTransport } from "../plugins/paseo/plugin/server/sdk.js";
import type {
  KanshiCountsReport as PaseoCountsReport,
  KanshiReport as PaseoBoardReport,
  KeiyakuRepo,
  KeiyakuSdk,
} from "../plugins/paseo/plugin/server/sdk.js";
import { ProviderEventSchema, type ProviderEvent, type ProviderRegistration } from "@getpaseo/plugin/server/provider";
import type { PluginServerContext, PluginServerContribution, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { PluginClientContext, PluginClientContribution, PluginTimelineRendererContribution } from "@getpaseo/plugin/client";
import type { keiyakuToolTimelineTransformer } from "../plugins/paseo/plugin/client/transform.js";
import * as pluginRuntime from "@getpaseo/plugin";
import * as zod from "zod";

const at = "2026-10-16T00:00:00.000Z";
// Select a built public package, not the tests' source imports, for SDK discovery.
const publicPackage = process.env.KEIYAKU_PUBLIC_PACKAGE ?? resolve(".");
const publicEntry = join(publicPackage, "build/src/index.js");
const require = createRequire(import.meta.url);
const serverDirectory = dirname(require.resolve("@getpaseo/server"));

async function compilePaseo() {
  const pluginDirectory = resolve("plugins/paseo/plugin");
  const installed = (file: string) => import(pathToFileURL(join(serverDirectory, "plugins", file)).href);
  const { compilePlugin } = await installed("compiler.js");
  const { evaluateBundle } = await installed("bundle-evaluator.js");
  const { serverBundle, clientBundle } = await compilePlugin({
    server: join(pluginDirectory, "index.server.ts"), client: join(pluginDirectory, "index.client.tsx"),
  });
  assert.ok(typeof serverBundle === "string" && typeof clientBundle === "string");
  const clientFactory = globalThis.eval(clientBundle) as (load: (name: string) => unknown) => { default: PluginClientContribution };
  const fragment = Symbol("Fragment");
  const jsx = (type: unknown, props: { children?: unknown }) => typeof type === "function" ? type(props) : type === "Icon" ? props : props.children;
  const hostModules = new Map<string, unknown>([
    ["zod", zod], ["@getpaseo/plugin", pluginRuntime], ["@getpaseo/plugin/client", { useWorkspace: () => undefined }],
    ["react", { Fragment: fragment, useMemo: (run: () => unknown) => run(),
      useState: (value: unknown) => [value, () => {}], useRef: (current: unknown) => ({ current }),
      useCallback: (fn: unknown) => fn, useEffect: () => {},
      useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() }],
    ["react/jsx-runtime", { jsx, jsxs: jsx, Fragment: fragment }],
    ["react-native", { View: "View", Text: "Text", Pressable: "Pressable", ScrollView: "ScrollView" }],
    ["@getpaseo/plugin/client/ui", { ComposerPill: "ComposerPill", Icon: "Icon", ScrollView: "ScrollView", useToast: () => ({}) }],
  ]);
  return {
    server: evaluateBundle(serverBundle) as PluginServerContribution,
    client: clientFactory((id) => {
      assert.ok(hostModules.has(id), `Unexpected client runtime require: ${id}`);
      return hostModules.get(id);
    }).default,
  };
}

const fakeSdk = `import { setTimeout as delay } from "node:timers/promises";
let control = {};
export const set = (values) => { control = values; };
export const tellStarted = Promise.withResolvers();
export const streams = [];
export class Akuma {
  constructor(id) { this.id = id; }
  async tell(_text, { signal }) {
    tellStarted.resolve(signal);
    if (control.tellPending) await new Promise(() => {});
    if (control.tellDelayMs) await delay(control.tellDelayMs, undefined, { signal });
    return { kind: "told", akumaId: control.tellTarget ?? this.id, tellId: "tell/1" };
  }
  async status() { return control.status ?? {}; }
  stream({ signal }) {
    let opened = false;
    const observation = { signal, returned: false };
    streams.push(observation);
    return { [Symbol.asyncIterator]: () => ({
      async next() {
        const { streamDelayMs, streamHistory } = control;
        if (opened) await delay(streamDelayMs ?? 0, undefined, { signal });
        opened = true;
        return { done: false, value: streamHistory ?? {"rows":[],"omitted":0,"hasEarlier":false,"hasLater":false,"historyLost":false,"lowestRetained":null,"highest":null} };
      },
      async return() { observation.returned = true; return { done: true, value: undefined }; },
    }) };
  }
}
export const Akumas = { of: () => ({ akuma: (id) => new Akuma(id) }) };
export const Attribution = { of: () => ({ origin: () => null }) };
function failAt(stage) { if (control.failure === stage) throw new Error(stage + " failed"); }
export const Repo = { async at() {
  failAt("repo");
  throw Object.assign(new Error("no repository"), { code: "no-git-world" });
} };
export const World = {
  async locate(cwd) { failAt("locate"); return cwd; },
  async established() { failAt("established"); return true; },
};
export const Kanshi = { of: () => ({
  counts: async () => ({ contracts: 0, akuma: 3, debts: 0 }),
  board: async () => control.board,
}) };
`;

async function fakeTransport(t: TestContext, timeoutMs?: number) {
  const directory = temporaryDirectory(t, "paseo-sdk-fake-");
  const entry = join(directory, "sdk.mjs");
  await writeFile(entry, fakeSdk);
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "@astrosheep/keiyaku", version: "0.0.0",
    type: "module", exports: { ".": "./sdk.mjs" } }));
  const { set, tellStarted, streams } = await import(pathToFileURL(entry).href) as {
    set(values: Record<string, unknown>): void;
    tellStarted: { promise: Promise<AbortSignal> };
    streams: { signal: AbortSignal; returned: boolean }[];
  };
  const transport = createSdkTransport({ entry, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  t.after(() => transport.close());
  return { transport, set, entry, tellStarted: tellStarted.promise, streams };
}

const absentCounts = { present: false, contracts: 0, runningAkumas: 0, debts: 0 };
const counts = (runningAkumas: number) => ({ ...absentCounts, present: true, runningAkumas });

function usePath(t: TestContext, path: string, append = false) {
  const previous = process.env.PATH;
  process.env.PATH = append && previous ? `${path}${delimiter}${previous}` : path;
  t.after(() => { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; });
}

test("Kanshi keeps missing workspaces subscribed and reports discovery failures until recovery", async t => {
  const { entry, set } = await fakeTransport(t);
  const root = dirname(entry);
  await symlink(entry, join(root, "keiyaku"));
  usePath(t, root);
  const cwd = join(root, "workspace");
  assert.deepEqual(await readKanshiCounts(join(entry, "not-a-directory")), absentCounts);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const hub = createCountsHub();
  t.after(() => hub.close());
  const events: CountsEvent[] = [];
  await hub.subscribe({ cwd }, { signal: t.signal, async push(event) { events.push(event); } });
  await waitForCondition("missing workspace observed", () => events.length > 0);
  assert.deepEqual(events.shift(), absentCounts);
  const next = async () => {
    t.mock.timers.tick(60_000);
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
    set({ failure });
    assert.deepEqual(await next(), { error: `${failure} failed` });
  }
  set({});
  assert.deepEqual(await next(), counts(3));
  await t.test("board links preserve owner life outside the roster and do not infer missing life", async () => {
    const linked = "aku/test/12345678", unknown = "aku/test/11111111";
    set({ board: {
      kind: "world", observedAt: at,
      contracts: { counts: { delivered: 1, undelivered: 2 }, rows: [
        { id: "kei/linked", akumas: [{ id: linked, life: "running" }] },
        { id: "kei/unknown", akumas: [{ id: unknown }] },
        { id: "kei/checks", delivered: true, gates: [{ gate: "verified", requirementCount: 5, unmet: [
          { index: 1, state: "missing" },
          { index: 2, state: "stale", priorVerdict: "satisfied", staleReason: "snapshot-changed" },
          { index: 3, state: "unsatisfied" },
          { index: 4, state: "stale", priorVerdict: "satisfied", staleReason: "snapshot-changed" },
        ] }] },
      ] },
      akumas: { rows: [{ id: unknown, life: "running" }, { id: "aku/test/22222222", life: "asleep" }], more: true, total: 3 },
      debts: { kind: "absent" },
    } });
    const board = kanshiBoardOutputSchema.parse(await readKanshiBoard(cwd));
    assert.deepEqual(board.contracts.rows.slice(0, 2).map(({ mark, akumas }) => ({ mark, akumas })), [
      { mark: "\u25cf", akumas: [{ label: linked, life: "running" }] },
      { mark: "?", akumas: [{ label: unknown }] },
    ]);
    assert.equal(board.akumas.rows.find(({ life }) => life === "asleep")?.mark, "\u25cb");
    assert.deepEqual(board.contracts.rows.find(({ id }) => id === "kei/checks")?.gates[1], {
      box: "!", label: "verify", detail: "1/5; #3 failed; #2, #4 stale: snapshot changed; #1 missing",
    });
  });
});

test("count subscriptions refresh on workspace changes and notify, and release their watchers", { timeout: 8_000 }, async t => {
  const { entry } = await fakeTransport(t);
  const root = await realpath(dirname(entry));
  await symlink(entry, join(root, "keiyaku"));
  usePath(t, root);
  const cwd = join(root, "workspace");
  const debts = join(cwd, ".keiyaku", "debts");
  await mkdir(debts, { recursive: true });

  const watch = fs.watch;
  const active = new Map<string, FSWatcher>();
  const instrumented = t.mock.method(fs, "watch", (
    path: string, options: { persistent: boolean; recursive: boolean }, changed: (event: string, filename: string | null) => void,
  ) => {
    assert.equal(options.persistent, false);
    const watcher = watch(path, options, changed);
    active.set(path, watcher);
    watcher.once("close", () => active.delete(path));
    return watcher;
  });
  syncBuiltinESMExports();
  t.after(() => { instrumented.mock.restore(); syncBuiltinESMExports(); });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const hub = createCountsHub();
  t.after(() => hub.close());
  const events: CountsEvent[] = [];
  const subscribe = () => hub.subscribe({ cwd }, { signal: t.signal, async push(event) { events.push(event); } });
  const wait = (description: string, condition: () => boolean) => waitForCondition(description, condition, { budgetMs: 2_000 });
  const release = await subscribe();
  await wait("initial counts and watchers", () => events.length === 1 && active.has(debts));
  t.mock.timers.tick(10_000);
  // Use the real watcher's event boundary without depending on OS change delivery timing.
  active.get(debts)!.emit("change", "change", "example.md");
  await wait("workspace change refresh", () => events.length >= 2);
  assert.deepEqual(events, [counts(3), counts(3)]);

  hub.notify(cwd);
  hub.notify(cwd);
  await wait("RPC invalidation refresh", () => events.length >= 3);
  assert.deepEqual(events, [counts(3), counts(3), counts(3)]);
  hub.notify();
  release();
  await wait("last listener released all watchers", () => active.size === 0);

  await subscribe();
  await wait("new subscription has fresh watchers", () => events.length === 4 && active.has(debts));
  hub.close();
  await wait("hub closed all watchers", () => active.size === 0);
});

test("count subscriptions keep lexical parents distinct from physical symlink parents", { timeout: 5_000 }, async t => {
  const root = await realpath(temporaryDirectory(t, "paseo-count-parent-"));
  const a = join(root, "a"), b = join(root, "b");
  await mkdir(a);
  await mkdir(join(b, "sub"), { recursive: true });
  await symlink(join(b, "sub"), join(a, "link"));
  const reads: string[] = [];
  const hub = createCountsHub(async cwd => {
    reads.push(cwd);
    return counts(cwd === a ? 1 : 2);
  });
  t.after(() => hub.close());
  for (const [cwd, expected] of [[a, counts(1)], [join(a, "link") + "/..", counts(2)]] as const) {
    const observed = deferred<CountsEvent>();
    await hub.subscribe({ cwd }, { signal: t.signal, async push(event) { observed.resolve(event); } });
    assert.deepEqual(await observed.promise, expected);
  }
  assert.deepEqual(reads, [a, b]);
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
    t.mock.method(globalThis, "setInterval", (tick: () => void, interval: number) => {
      assert.equal(interval, 60_000);
      // The initial lookup already saw ENOENT. Restore before the first poll.
      if (recovery === "early" && !timers.size) mkdirSync(canonical);
      timers.add(tick);
      return tick;
    });
    t.mock.method(globalThis, "clearInterval", (tick: () => void) => { timers.delete(tick); });
    const hub = createCountsHub(async cwd => {
      reads.push(cwd);
      await gate.promise;
      return counts(1);
    });
    t.after(() => hub.close());
    const a: CountsEvent[] = [], b: CountsEvent[] = [];
    const subscribe = (cwd: string, events: CountsEvent[]) =>
      hub.subscribe({ cwd }, { signal: t.signal, async push(event) { events.push(event); } });
    const releaseA = await subscribe(raw, a);
    if (recovery !== "early") {
      await waitForCondition("initial absence", () => a.length > 0 || reads.length > 0);
      assert.deepEqual(a.shift(), absentCounts);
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
    assert.deepEqual(b[0], counts(1));
    releaseB();
    assert.equal(timers.size, 1);
    releaseA();
    assert.equal(timers.size, 0);
  });
});

test("PATH discovery retries failed loads, names incompatible versions, and caches success", async (t) => {
  const directory = temporaryDirectory(t, "paseo-sdk-load-");
  const transport = createSdkTransport();
  t.after(() => transport.close());
  usePath(t, "");
  const windows = process.platform === "win32";
  const install = async (version: string, source: string): Promise<void> => {
    const bin = join(directory, version);
    const root = windows ? join(bin, "node_modules", "@astrosheep", "keiyaku") : join(bin, "package with spaces");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "@astrosheep/keiyaku", version,
      exports: { ".": { import: "./sdk.mjs", default: "./not-the-entry.mjs" } }, main: "./not-the-main.mjs" }));
    await writeFile(join(root, "sdk.mjs"), source);
    if (windows) await writeFile(join(bin, version === "1.0.0" ? "keiyaku.bat" : "keiyaku.cmd"), "");
    else {
      await writeFile(join(root, "cli.mjs"), "");
      await symlink(join(root, "cli.mjs"), join(bin, "keiyaku"));
    }
    process.env.PATH = bin;
  };
  const missing = await transport.probeStatus();
  assert.equal(missing.available, false);
  assert.match(missing.diagnostic, /executable is not on PATH/u);
  await install("0.0.1", "export class Akuma { stream() {} }");
  const incompatible = await transport.probeStatus();
  assert.equal(incompatible.available, false);
  assert.match(incompatible.diagnostic, /version 0\.0\.1.*Akumas\.of/u);
  await install("0.0.2", "export const Akumas = { of() {} }; export class Akuma {}");
  await assert.rejects(transport.status("/world", "aku/test/1", t.signal), /version 0\.0\.2.*Akuma\.prototype\.stream/u);
  await install("1.0.0", fakeSdk);
  const impostor = join(directory, "not-a-bin");
  await mkdir(join(impostor, windows ? "keiyaku.cmd" : "keiyaku"), { recursive: true });
  process.env.PATH = `${impostor}${delimiter}${process.env.PATH}`;
  assert.deepEqual(await transport.probeStatus(), { available: true });
  process.env.PATH = "";
  assert.deepEqual(await transport.status("/world", "aku/test/1", t.signal), {}, "the request reuses the probe's successful load");
});

test("caller lookup uses only Attribution, with no status fallback on absence, failure, or incompatibility", async (t) => {
  const dir = temporaryDirectory(t, "paseo-sdk-origin-");
  const caller = async (name: string, attribution: string) => {
    const entry = join(dir, name + ".mjs");
    await writeFile(entry, `
      export class Akuma { stream() {} }
      export const Akumas = { of() { throw new Error("caller lookup must not read status"); } };
      ${attribution}
    `);
    const transport = createSdkTransport({ entry });
    t.after(() => transport.close());
    return (akuId: string) => transport.caller("/world", akuId, t.signal);
  };
  const modern = await caller("modern", `export const Attribution = { of(world) { return { async origin(akumaId) {
    if (akumaId === "missing") return null;
    if (akumaId === "unreadable") throw new Error("origin read failed");
    return { caller: { kind: "akuma", world, akumaId } };
  } }; } };`);
  assert.deepEqual(await modern(AKU), { kind: "akuma", world: "/world", akumaId: AKU });
  assert.equal(await modern("missing"), undefined);
  await assert.rejects(modern("unreadable"), /origin read failed/u);
  const legacy = await caller("legacy", "");
  await assert.rejects(legacy(AKU), /does not expose Attribution\.of/u);
});

test("a bounded stream opening never submits a subscription after cancellation", async (t) => {
  const entry = join(temporaryDirectory(t, "paseo-sdk-opening-"), "sdk.mjs");
  await writeFile(entry, `await new Promise((resolve) => setTimeout(resolve, 100));\n${fakeSdk}`);
  const transport = createSdkTransport({ entry, timeoutMs: 20 });
  t.after(() => transport.close());
  const stream = transport.stream("/world", "aku/test/1", t.signal)[Symbol.asyncIterator]();
  await assert.rejects(stream.next(), /timed out after 20ms; the observation was released/u);
  const sdk = await import(pathToFileURL(entry).href) as { streams: unknown[] };
  assert.deepEqual(sdk.streams, [], "late SDK setup cannot open the abandoned observation");
  assert.equal((await stream.next()).done, true);
  const next = transport.stream("/world", "aku/test/1", t.signal)[Symbol.asyncIterator]();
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
  set({ streamHistory: raw });
  const stream = transport.stream("/world", "aku/test/1", t.signal)[Symbol.asyncIterator]();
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
  const content = "export const answer = 42;\n";
  set({ streamHistory: { ...raw, highest: 5, rows: [...raw.rows, {
    kind: "tool", name: "write", toolId: "write-1", phase: "completed", sequence: 4, turnSequence: 1, at,
    call: { kind: "fileChange", changes: [{ op: "add", path: "answer.ts", content }] }, result: { status: "ok" },
  }, { kind: "outcome", sequence: 5, turnSequence: 1, at, outcome: { kind: "answered", answer: "done" } }] } });
  const next = await stream.next();
  assert.ok(!next.done);
  mirror.publish(next.value);
  assert.deepEqual(events.flatMap((event) => event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item.detail] : []),
    [{ type: "write", filePath: "answer.ts", content }], "SDK preserves observed content as a native write preview");
  assert.ok(events.some((event) => event.type === "session.turn" && event.turnId === "isolation:turn/1" && event.state === "completed"));
  assert.equal(events.filter((event) => event.type === "timeline.item" && event.item.type === "notification").length, 2);
  await stream.return?.();

  for (const invalid of [{ kind: "unknown", sequence: "2", at }, { kind: "unknown", sequence: 2, at: "invalid" },
    { sequence: 2, at }]) {
    set({ streamHistory: { ...raw, rows: [invalid] } });
    await assert.rejects(transport.stream("/world", "aku/test/1", t.signal)[Symbol.asyncIterator]().next());
  }
});

const AKU = "aku/test/11111111";

test("a Tell receipt that does not name the submitted Akuma is an uncertain outcome", async (t) => {
  const { transport, set } = await fakeTransport(t);
  set({ tellTarget: "aku/other/11111111" });
  await assert.rejects(transport.tell("/world", AKU, t.signal, "change direction"),
    /outcome is uncertain/u);
});

test("close aborts every owned request and subscription and refuses new work", async (t) => {
  const { transport, set, tellStarted, streams } = await fakeTransport(t);
  set({ tellPending: true, streamHistory: frame(1), streamDelayMs: 5_000 });
  const inFlight = transport.tell("/world", AKU, t.signal, "change direction")
    .then(() => "resolved", (error: Error) => error.message);
  const requestSignal = await tellStarted;
  const stream = transport.stream("/world", "aku/test/1", t.signal)[Symbol.asyncIterator]();
  assert.deepEqual(pulled(await stream.next()), [1]);
  const idle = transport.stream("/world", "aku/other/1", t.signal)[Symbol.asyncIterator]();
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
  await assert.rejects(transport.stream("/world", "aku/test/1", t.signal)[Symbol.asyncIterator]().next(),
    /transport is closed/u);
  await assert.rejects(transport.tell("/world", AKU, t.signal, "change direction"),
    /transport is closed/u);
});

test("each SDK pull has its own custody and outlives the ordinary request timeout", async (t) => {
  const { transport, set, streams } = await fakeTransport(t, 400);
  const released = new AbortController();
  set({ streamHistory: frame(1) });
  const stream = transport.stream("/world", "aku/test/1", released.signal)[Symbol.asyncIterator]();
  assert.deepEqual(pulled(await stream.next()), [1], "opening returns the current window");
  set({ streamHistory: frame(2), streamDelayMs: 20 });
  const inFlight = stream.next();
  await assert.rejects(stream.next(), /already has a frame in flight/u);
  assert.deepEqual(pulled(await inFlight), [2], "the original pull still settles");

  const other = transport.stream("/world", "aku/other/1", t.signal)[Symbol.asyncIterator]();
  set({ streamHistory: frame(3), streamDelayMs: 1_200, tellDelayMs: 1_200 });
  assert.deepEqual(pulled(await other.next()), [3], "the sibling opens on its own current window");
  const pending = stream.next();
  released.abort("observation released");
  await assert.rejects(pending, { message: "observation released" });
  assert.equal((await stream.next()).done, true);
  assert.ok(streams[0]?.signal.aborted && streams[0].returned);
  assert.equal(streams[1]?.signal.aborted, false, "the sibling retains its observation");

  const status = { provider: "pi", cwd: "/akuma/worktree" };
  set({ streamHistory: frame(4), streamDelayMs: 1_200, tellDelayMs: 1_200, status });
  const idle = other.next();
  await Promise.all([
    transport.status("/world", AKU, t.signal).then((observed) => assert.deepEqual(observed, status)),
    assert.rejects(transport.tell("/world", AKU, t.signal, "change direction"), /timed out after 400ms/u),
    idle.then((result) => assert.deepEqual(pulled(result), [4], "request timeout does not bound an idle pull")),
  ]);
  const returning = assert.rejects(other.next(), /observation was released/u);
  await other.return?.();
  await returning;
  assert.ok(streams[1]?.signal.aborted && streams[1].returned);
  assert.equal((await other.next()).done, true);
});

// Check the host slice and the complete projector call with the native producer's report.
function assertSdkTypes<
  _Counts extends PaseoCountsReport,
  _Board extends PaseoBoardReport,
  _Repo extends KeiyakuRepo,
  _Akumas extends KeiyakuSdk["Akumas"] & { of(world: string): { aliases: NonNullable<ReturnType<KeiyakuSdk["Akumas"]["of"]>["aliases"]> } },
  _Tell extends zod.output<typeof tellSchema>,
  _Images extends NonNullable<AkumaTellOptions["images"]>,
  _Projector extends (report: _Board, mirrorIds?: Parameters<typeof bundledProjector>[1]) => ReturnType<typeof bundledProjector>,
>(): void {}

async function checkClientRegistration(contribute: PluginClientContribution, providerSeal: string) {
  const added: string[] = [], removed: string[] = [];
  const track = (name: string) => { added.push(name); return () => { removed.push(name); }; };
  let transform!: typeof keiyakuToolTimelineTransformer;
  let renderer!: PluginTimelineRendererContribution;
  let slash!: Parameters<PluginClientContext["addSlashCommand"]>[0];
  let panel!: Parameters<PluginClientContext["addWorkspacePanel"]>[0];
  const cleanup = await contribute({
    addTimelineTransformer(value: typeof transform) { transform = value; return track("transformer"); },
    addTimelineRenderer(value: typeof renderer) { renderer = value; return track("renderer"); },
    addComposerPillItem: () => track("pill"),
    addWorkspacePanel(value: typeof panel) { panel = value; return track("panel"); },
    addCommandCenterItem: () => track("command"),
    addSlashCommand(value: typeof slash) { slash = value; return track("slash"); },
  } as unknown as PluginClientContext);
  try {
    assert.deepEqual(added, ["transformer", "renderer", "pill", "panel", "command", "slash"]);
    assert.equal(slash.name, "kanshi");
    assert.equal(slash.context, "workspace");
    const opened: unknown[] = [];
    await slash.onSubmit({ context: "workspace", args: "", workspaceLayout: {
      open(target: unknown) { opened.push(target); },
    } } as Parameters<typeof slash.onSubmit>[0]);
    assert.deepEqual(opened, [{ panelId: panel.id }]);
    const boardHeader = JSON.stringify((panel.Component as (props: unknown) => unknown)({
      theme: { colors: { background: "#fff" } }, layout: { platform: "web", compact: false },
    }));
    assert.match(boardHeader, /"監視"/u);
    const sealMatch = boardHeader.match(/"svg":("(?:\\.|[^"\\])*")/u);
    assert.ok(sealMatch, "Kanshi header renders an inline SVG seal");
    const boardSeal = JSON.parse(sealMatch[1]!) as string;
    assert.equal(pluginRuntime.findSvgIconProblem(boardSeal), null);
    assert.notEqual(boardSeal.trim(), providerSeal.trim(), "Kanshi and provider use distinct seals");
    const item = transform.transform({ phase: "complete", item: { type: "tool_call", callId: "tell",
      name: "keiyaku_tools.tell", status: "completed", error: null, detail: { type: "unknown",
        input: { selector: "@scout", prompt: "Summarize", wait: "2m" }, output: { structuredContent: {
          kind: "told", akumaId: "aku/worker/abcd1234", turn: "turn/4",
          outcome: { turn: "turn/4", state: "done", answer: "**All green.**" },
        } },
      },
    } })?.items[0];
    assert.ok(item && item.kind === renderer.kind);
    const render = (item: unknown, defaultExpanded: boolean) => JSON.stringify(renderer.Component({
      item, theme: { colors: { background: "#fff" } }, layout: { platform: "web", compact: false }, defaultExpanded,
    } as Parameters<typeof renderer.Component>[0]));
    assert.match(render(item, true), /"Prompt".*Summarize.*"Answer".*All green/u);

    const edits = [{ oldText: "Old title", newText: "New title\nSecond line" }];
    const amended = transform.transform({ phase: "complete", item: { type: "tool_call", callId: "amend",
      name: "keiyaku_amend", status: "completed", error: null, detail: { type: "unknown",
        input: { selector: "kei/demo-1234", reason: "Clarify the title", edits }, output: { content: [{ type: "text", text: "amended document" }] },
      },
    } })?.items[0];
    assert.ok(amended && amended.kind === renderer.kind);
    const collapsed = render(amended, false);
    assert.match(collapsed, /"\+2".*"-1"/u);
    assert.match(collapsed, /Clarify the title/u);
    assert.doesNotMatch(collapsed, /Old title|New title/u);
    assert.match(render(amended, true), /"Reason".*Clarify the title.*"Edits".*"-".*"Old title".*"\+".*"New title".*"Second line".*amended document/u);
  } finally { await cleanup(); }
  assert.deepEqual(removed, added.toReversed());
}

test("Paseo compiles and registers both entries; the real public SDK feeds the registered mirror", { timeout: 90_000 }, async (t) => {
  assertSdkTypes<KanshiCountsReport, KanshiReport, Repo, typeof Akumas, AkumaTellResult, NonNullable<Parameters<Tell>[4]>, typeof sourceProjector>();
  const bundle = await compilePaseo();
  let provider!: ProviderRegistration;
  const registered: string[] = [];
  type CountsContext = Pick<PluginSubscriptionContext<CountsEvent>, "push" | "signal">;
  let readBoard!: (cwd: string) => Promise<KanshiBoardData>;
  let watchCounts!: (cwd: string, context: CountsContext) => Promise<() => void>;
  const cleanup = await bundle.server({
    registerProvider(value: ProviderRegistration) { provider = value; },
    handle({ name }: { name: string }, run: (input: { cwd: string }, context?: CountsContext) => Promise<unknown>) {
      registered.push(name);
      if (name === "keiyaku.kanshi.board") readBoard = async (cwd) => kanshiBoardOutputSchema.parse(await run({ cwd }));
      if (name === "keiyaku.kanshi.counts.watch") watchCounts = (cwd, context) => run({ cwd }, context) as Promise<() => void>;
    },
    addHook: () => () => {}, before: () => () => {}, on: () => () => {},
  } as unknown as PluginServerContext);
  t.after(cleanup);
  assert.equal(provider.id, "keiyaku");
  assert.equal(provider.icon, "icon.svg");
  const { readPluginProviderIcon } = await import(pathToFileURL(join(serverDirectory, "plugins/provider-icon.js")).href);
  const svg = await readPluginProviderIcon(resolve("plugins/paseo/plugin"), provider.icon);
  assert.equal(pluginRuntime.findSvgIconProblem(svg), null);
  await t.test("client registers a renderable timeline card and Kanshi surfaces", () => checkClientRegistration(bundle.client, svg));
  assert.deepEqual(registered, ["refresh", "attach", "keiyaku.kanshi.counts", "keiyaku.kanshi.board", "keiyaku.kanshi.counts.watch"]);

  const value = await soulFixture("paseo-sdk-bundle-");
  const { paths, id: akuId } = value.allocated;
  const root = await realpath(value.root);
  const leash = (await HeldAkumaLeash.try(paths))!;
  t.after(() => { leash.release(); value.close(); });
  const bin = temporaryDirectory(t, "paseo-sdk-bin-");
  await symlink(join(publicPackage, "build/src/cli/index.js"), join(bin, "keiyaku"));
  usePath(t, bin, true);
  await t.test("passive board reads do not refresh subscribed counts", async t => {
    const cwd = temporaryDirectory(t, "paseo-quiescent-workspace-");
    const events: CountsEvent[] = [];
    const release = await watchCounts(cwd, { signal: t.signal, async push(event) { events.push(event); } });
    try {
      await waitForCondition("initial counts", () => events.length > 0);
      assert.equal((await readBoard(cwd)).present, false);
      await delay(500); // Let any board-triggered debounce elapse, well before the fallback.
      assert.deepEqual(events, [absentCounts]);
    } finally {
      release();
    }
  });
  assert.ok(provider.status);
  assert.deepEqual(await provider.status({}), { available: true });
  const transport = createSdkTransport({ entry: publicEntry });
  t.after(() => transport.close());
  const connection = await provider.connect({ versions: [1], capabilities: ["session.persistence", "prompt.message", "prompt.image"] });
  t.after(() => connection.close());
  assert.ok(connection.capabilities.includes("prompt.image"));
  await writeFile(join(root, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  await leash.birth(paths, value.soul, undefined, "observer");
  const { sequence: bodySequence } = await leash.recordBody(paths, { leashTakenAt: at });
  const start = () => beginTurn(paths, { bodySequence, startedAt: at });
  const { sequence: turnSequence } = await start();
  const append = (event: AgentEvent, sequence = turnSequence) => appendActivity(paths, { turnSequence: sequence, at, event });
  const answer = (text: string, sequence = turnSequence) => endTurn(paths, { turnSequence: sequence, completedAt: at,
    outcome: { kind: "answered", answer: text, session: { sessionId: "paseo-sdk-evaluated" } } });
  await append({ type: "thought", text: "checking the real core" });
  const narrated: AgentEvent[] = [];
  const emit = (event: AgentEvent) => { narrated.push(event); };
  const pi: PiEventState = { answer: "", assistantSeen: false, tools: new ToolObservations(emit) };
  const observe = async (event: AgentSessionEvent) => {
    translatePiEvent(event, pi, emit);
    for (const translated of narrated.splice(0)) await append(translated);
  };
  await observe({ type: "tool_execution_start", toolCallId: "edit-1", toolName: "edit", args: { path: "src/a.ts" } });

  const events: ProviderEvent[] = [];
  connection.onEvent((event) => {
    ProviderEventSchema.parse(event);
    events.push(event);
  });
  await connection.send({ type: "session.open", requestId: "open", sessionId: "session", history: "replay",
    config: { cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true, providerOptions: { world: root, akuId } } });
  const items = () => events.flatMap((event) => event.type === "timeline.item" ? [event.item] : []);
  const turns = () => events.flatMap((event) => event.type === "session.turn" ? [event.state] : []);
  const notices = () => items().filter((item) => item.type === "notification");
  const speech = () => items().filter((item) => item.type === "assistant_message");
  const tools = () => items().filter((item) => item.type === "tool_call");
  assert.deepEqual(turns(), ["started"]);
  assert.equal(events.filter((event) => event.type === "session.ready").length, 1);
  assert.ok(items().some((item) => item.type === "reasoning" && item.text === "checking the real core"));
  assert.deepEqual(notices(), [{ type: "notification", id: "keiyaku:surveillance/1", level: "info", message: "Surveilled: observer" }]);
  assert.equal(await recordSurveillance(paths, akuId, "observer", true), "recorded");
  await waitForCondition("mirror sees surveillance removal", () => notices().some((item) => item.message === "Unsurveilled: observer"));
  assert.deepEqual(turns(), ["started"], "a surveillance notification cannot start or finish a Turn");

  const patch = "@@ -1,1 +1,1 @@\n-const answer = 1;\n+const answer = 2;\n";
  await observe({ type: "tool_execution_end", toolCallId: "edit-1", toolName: "edit", isError: false,
    result: { content: [{ type: "text", text: "edited src/a.ts" }], details: { patch } } });
  await observe({ type: "tool_execution_start", toolCallId: "shell", toolName: "bash", args: { command: "npm test" } });
  await observe({ type: "tool_execution_end", toolCallId: "shell", toolName: "bash", isError: false,
    result: { content: [{ type: "text", text: "3 passing\n" }] } });
  await waitForCondition("native Pi completions reach Paseo", () => tools().length >= 4);
  assert.deepEqual(tools().map(({ callId, status }) => [callId, status]), [
    ...["running", "completed"].map((status) => [`tool/${turnSequence}/edit-1`, status]),
    ...["running", "completed"].map((status) => [`tool/${turnSequence}/shell`, status]),
  ]);
  assert.deepEqual(tools()[1]?.detail, { type: "edit", filePath: "src/a.ts", unifiedDiff: patch });
  assert.deepEqual(tools()[3]?.detail, { type: "shell", command: "npm test", output: "3 passing\n" });

  await append({ type: "assistant", text: "the final line" });
  await waitForCondition("live narration", () => speech().length > 0);
  const liveId = speech()[0]?.id;
  assert.match(liveId ?? "", /^keiyaku:said\//u);
  await answer("the final line");
  await waitForCondition("first outcome", () => turns().includes("completed"));
  assert.deepEqual(speech().map(({ id }) => id), [liveId], "identical final speech displays only once");
  const { sequence: later } = await start();
  await waitForCondition("later Turn crosses the same idle observation", () => turns().length === 3);
  assert.deepEqual(turns(), ["started", "completed", "started"]);
  await append({ type: "permission", truncated: true, requests: [
    { id: "1", tool: "write", action: "edit files", resources: ["src/one.ts", "src/two.ts"] },
    { id: "2", action: "read secret", resources: ["config.env"] },
    { id: "3", tool: "bash", action: "run tests", resources: [] },
    { id: "4", action: "run formatter", resources: [] },
  ] }, later);
  const permission = () => notices().find((item) => item.id?.startsWith("keiyaku:permission/"));
  await waitForCondition("approval notice", () => permission() !== undefined);
  assert.equal(permission()?.level, "warning");
  assert.match(permission()?.message ?? "", /^Awaiting approval: edit files \u00b7 write \u00b7 src\/one\.ts/u);
  assert.ok(!notices().some((item) => item.message.startsWith("Observation incomplete")));
  assert.deepEqual((await readBoard(root)).akumas.rows.find(({ id }) => id === akuId)?.awaitingApproval, [
    "write: edit files (src/one.ts, src/two.ts)", "read secret (config.env)", "bash: run tests (clipped)",
  ]);

  await t.test("the compiled provider submits a textual attachment independently of later delivery evidence", async () => {
    await connection.send({ type: "session.prompt", sessionId: "session", prompt: {
      clientMessageId: "forge-context", delivery: "auto", input: { type: "message", content: [{
        type: "forge_issue", mimeType: "application/paseo-forge-issue", forge: "github", number: 12,
        title: "Change direction", url: "https://example.test/issues/12",
      }] },
    } });
    assert.ok(events.some((event) => event.type === "session.prompt_result" &&
      event.clientMessageId === "forge-context" && event.result.type === "completed"));
    const pending = (await readHeart(paths)).pending;
    assert.equal(pending.length, 1);
    const { id: tellId } = pending[0]!;
    const stream = transport.stream(root, akuId, t.signal)[Symbol.asyncIterator]();
    try {
      const first = await stream.next();
      assert.ok(!first.done);
      const recorded = first.value.rows.find((row) => row.kind === "tell");
      assert.equal(recorded?.tellId, tellId);
      assert.equal(recorded.text, "GitHub Issue #12: Change direction\nhttps://example.test/issues/12");
      assert.equal(recorded.state, "pending");
      assert.deepEqual(recorded.deliveries, []);
      await bindTellsToTurn(paths, { turnSequence: later, tellIds: [tellId], boundAt: at });
      await recordTellDeliveries(paths, [{ tellId, turnSequence: later, route: "live", receipt: "required", fence: "test-live", deliveredAt: at }]);
      for (;;) {
        const result = await stream.next();
        assert.ok(!result.done);
        const rows = result.value.rows.filter((row) => row.kind === "tell");
        assert.equal(rows.length, 1, "observation never resubmits");
        const evidence = rows[0]!;
        assert.equal(evidence.tellId, tellId);
        if (evidence.deliveries.length === 0) continue;
        assert.deepEqual(evidence.deliveries, [{ deliveredAt: at, route: "live", turnSequence: later }]);
        assert.equal(evidence.state, "pending", "delivery does not invent the stronger native receipt");
        break;
      }
    } finally { await stream.return?.(); }
  });
  await t.test("image-only and mixed Paseo prompts persist in Heart without exposing pixels in stream or mirror", async (t) => {
    const png = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAioAAAAASUVORK5CYII=" } as const;
    const gif = { mimeType: "image/gif", data: "R0lGODlhAQABAIABAP///wAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" } as const;
    const { Akumas } = await import(pathToFileURL(publicEntry).href) as Pick<typeof import("../src/index.js"), "Akumas">;
    const akuma = Akumas.of(value.root).akuma(akuId);
    for (const [clientMessageId, text, images] of [["image-only", "", [png]], ["mixed", "Compare these", [gif, png]]] as const) {
      const content = images.map((image) => ({ type: "image" as const, ...image }));
      await connection.send({ type: "session.prompt", sessionId: "session", prompt: {
        clientMessageId, delivery: "auto", input: { type: "message",
          content: [...content, ...(text ? [{ type: "text" as const, text }] : [])] },
      } });
      assert.ok(events.some((event) => event.type === "session.prompt_result" &&
        event.clientMessageId === clientMessageId && event.result.type === "completed"));
      const messages = items().filter((item) => item.type === "user_message" && item.clientMessageId === clientMessageId);
      const prefix = "keiyaku:tell/";
      const [message] = messages;
      assert.ok(message?.id);
      assert.ok(message.id.startsWith(prefix));
      const tellId = message.id.slice(prefix.length);
      assert.deepEqual(items().filter((item) => item.id === message.id), [{ type: "user_message", id: message.id, text, clientMessageId }]);
      const tell = await readTell(paths, tellId);
      assert.ok(tell?.images);
      assert.equal(tell.body, text);
      assert.deepEqual(tell.images.map(({ mimeType, bytes }) => ({ mimeType, data: Buffer.from(bytes).toString("base64") })), images);

      const stream = akuma.stream({ signal: t.signal })[Symbol.asyncIterator]();
      try {
        const window = await stream.next();
        assert.ok(!window.done);
        const row = window.value.rows.find((row) => row.kind === "tell" && row.tellId === tellId);
        assert.ok(row?.kind === "tell" && row.text === text && !("images" in row));
        const observed = JSON.stringify([window.value, events]);
        for (const { data } of images) assert.ok(!observed.includes(data), "input bytes are not observation data");
      } finally { await stream.return?.(); }
    }
  });
  await append({ type: "assistant", text: "progress" }, later);
  await answer("distinct answer", later);
  await waitForCondition("second outcome", () => turns().length === 4);
  assert.deepEqual(speech().map(({ text }) => text), ["the final line", "progress", "distinct answer"]);

  await t.test("Kanshi projects canonical prerequisite IDs even after abandonment", async () => {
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
    assert.deepEqual((await readBoard(repository.path)).contracts.rows.find(({ id }) => id === dependent.contractId)?.needs, [
      { id: active.contractId, state: "active" }, { id: abandoned.contractId, state: "abandoned" },
    ]);
  });
});
