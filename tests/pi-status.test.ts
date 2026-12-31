import { noGitWorldError } from "../src/git/repository.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { World } from "../src/index.js";
import { contractId } from "../src/core/facts/types.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import { contractSummary, kanshiReport } from "./support/cli-fixtures.js";
import { harnessOwner } from "@astrosheep/square";
import { boardOverlay, registerKeiyakuStatus } from "../src/pi/status.js";
import { deferred, temporaryDirectory } from "./support/process.js";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Readers = NonNullable<Parameters<typeof registerKeiyakuStatus>[2]>;
const flush = async () => await new Promise<void>((resolve) => setImmediate(resolve));

function fixture(readers?: Readers, onStatus?: (text: string | undefined) => void) {
  const handlers = new Map<string, Handler[]>();
  const writes: Array<[string, string | undefined]> = [];
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const pi = {
    on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) { commands.set(name, command); },
  } as unknown as ExtensionAPI;
  const context = (mode: string, cwd = "/fixture", session = "session") => ({
    mode, cwd, sessionManager: { getSessionId: () => session },
    ui: { setStatus(key: string, text: string | undefined) { writes.push([key, text]); onStatus?.(text); } },
  }) as unknown as ExtensionContext;
  const emit = (name: string, ctx: ExtensionContext) => {
    for (const handler of handlers.get(name) ?? []) void handler({}, ctx);
  };
  registerKeiyakuStatus(pi, (ctx) => ({
    cwd: ctx.cwd, environment: {},
    identity: { owner: harnessOwner({ channel: "pi", session: ctx.sessionManager.getSessionId() }) },
  }), readers);
  return { writes, commands, context, emit };
}

const report = (akuma: unknown, contracts: unknown, debts: unknown) => ({
  root: null, observedAt: new Date().toISOString(), akuma, contracts, debts,
});
const absent = { kind: "absent" };
const failed = { kind: "failed", failure: { message: "unavailable" } };
const counts = {
  delivered: 0, undelivered: 1, awaitingReview: 0, awaitingVerification: 0,
  negativeEvidence: 0, blockedOnPrerequisites: 0,
};
const tui = { terminal: { rows: 20 }, requestRender() {} } as unknown as TUI;
const theme = { fg: (_color: string, text: string) => text } as Theme;

test("a small World overlay can reach the last wrapped row and return to the first", () => {
  let closed = false, rendered = false;
  const tui = { terminal: { rows: 8 }, requestRender() { rendered = true; } } as unknown as TUI;
  const report = kanshiReport(
    { counts, rows: [contractSummary({ title: "契約".repeat(50) })] },
    { akumas: {}, debts: { rows: [{ id: "debt/last-item", priority: 1, title: "Last item", disposition: "ready" }] } },
  );
  const board = boardOverlay(report, tui, theme, () => { closed = true; });
  assert.match(board.render(24).join("\n"), /CONTRACTS/u);
  board.handleInput("\u001b[F");
  assert.ok(rendered);
  assert.match(board.render(24).join("\n"), /debt\/last-item/u);
  board.handleInput("\u001b[H");
  assert.match(board.render(30).join("\n"), /CONTRACTS/u);
  board.handleInput("q");
  assert.ok(closed);
});

test("World overlay keeps hanging indent on wrapped rows and separates header and footer", () => {
  const row = {
    ...contractSummary({ id: contractId("kei/browser-d912"), title: "Browser playthrough" }),
    prerequisites: ["hud-b711", "engine-a102", "physics-b203"].map((id) => ({
      contractId: contractId(`kei/${id}`), state: "active" as const,
    })),
  };
  const report = kanshiReport({ counts, rows: [row] }, { akumas: {}, debts: {} });
  const rendered = boardOverlay(report, tui, theme, () => {}).render(48);
  assert.equal(rendered[1], "");
  assert.equal(rendered.at(-2), "");
  const idRow = rendered.findIndex((line) => line.includes("kei/browser-d912"));
  assert.ok(idRow >= 0 && idRow + 1 < rendered.length);
  assert.ok(rendered[idRow + 1]!.startsWith("      "), "overlay wraps continuation lines with pad + 5-space hanging indent");
});

test("/keiyaku uses the typed board reader and never presents a failed read as empty", async () => {
  const scopes: unknown[] = [];
  const repo = { root: "/primary" };
  let readFails = false;
  const readers = {
    repo: async () => repo,
    world: async () => ({ root: "/primary" }),
    board: async (scope: unknown) => {
      scopes.push(scope);
      if (readFails) throw new Error("read failed");
      const owner = harnessOwner({ channel: "pi", session: "session" });
      return kanshiReport({ kind: "absent" }, {
        akumas: { rows: [{ id: parseAkumaId("aku/worker/00000001").id, life: "asleep", surveillants: [owner] }] },
      });
    },
  } as unknown as Readers;
  const f = fixture(readers);
  let rendered: string[] = [];
  const ctx = {
    ...f.context("tui", "/worktree"), hasUI: true,
    ui: {
      custom: async (create: (...args: unknown[]) => { render(width: number): string[] }) => {
        rendered = create(tui, theme, undefined, () => {}).render(80);
      },
    },
  } as unknown as ExtensionCommandContext;
  const command = f.commands.get("keiyaku")!;
  await command.handler("", ctx);
  assert.deepEqual(scopes, [{ world: "/primary", repo }]);
  assert.match(rendered.join("\n"), /aku\/worker\/00000001[^]*watching/u);
  readFails = true;
  await command.handler("", ctx);
  assert.match(rendered.join("\n"), /status unavailable/u);
});

test("only TUI starts asynchronous observations; scope and section availability stay honest", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: unknown[] = [];
  const first = deferred<unknown>();
  const repo = { root: "/primary" };
  const readers = {
    repo: async (input: unknown) => { calls.push(input); return repo; },
    world: async (input: unknown) => { calls.push(input); return { root: "/primary" }; },
    counts: async (scope: unknown, options: unknown) => { calls.push({ scope, options }); return await first.promise; },
  } as unknown as Readers;
  const f = fixture(readers);
  assert.deepEqual(calls, []);
  assert.deepEqual(f.writes, []);
  assert.deepEqual([...f.commands.keys()], ["keiyaku"]);
  for (const mode of ["rpc", "json", "print"]) {
    const ctx = f.context(mode);
    f.emit("session_start", ctx); f.emit("agent_settled", ctx); f.emit("session_shutdown", ctx);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(f.writes, []);
  const ctx = f.context("tui", "/worktree");
  f.emit("session_start", ctx);
  assert.deepEqual(f.writes, [["keiyaku", "aku ? · kei ? · debt ?"]]);
  await flush();
  assert.deepEqual(calls, [
    "/worktree", { cwd: "/worktree", repositoryRoot: "/primary" },
    { scope: { world: "/primary", repo }, options: { akumaCaller: { kind: "external", integration: "pi", id: "session" } } },
  ]);
  first.resolve(report(0, absent, failed));
  await flush();
  assert.deepEqual(f.writes.at(-1), ["keiyaku", "aku 0 running · kei - · debt ?"]);
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(calls.length, 6);
  f.emit("session_shutdown", ctx);
  assert.deepEqual(f.writes.at(-1), ["keiyaku", undefined]);
  ctx.sessionManager.getSessionId = () => { throw new Error("session unavailable"); };
  f.emit("session_start", ctx);
  await flush();
  assert.deepEqual(calls.at(-1), { scope: { world: "/primary", repo }, options: { akumaCaller: null } });
  f.emit("session_shutdown", ctx);
});

test("the Pi footer renders zero from an actual empty World", { timeout: 10_000 }, async (t) => {
  const world = await World.at(temporaryDirectory(t, "pi-footer-world-"));
  const shown = deferred<string>();
  const f = fixture(undefined, (text) => {
    if (text !== undefined && text !== "aku ? · kei ? · debt ?") shown.resolve(text);
  });
  const ctx = f.context("tui", world);
  t.after(() => f.emit("session_shutdown", ctx));
  f.emit("session_start", ctx);
  assert.equal(await shown.promise, "aku 0 running · kei - · debt 0 open");
});

test("settled bursts coalesce, replacement fences delayed reads, and failures do not preserve old values", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads: Array<ReturnType<typeof deferred<unknown>>> = [];
  const worlds: unknown[] = [];
  const callers: unknown[] = [];
  let discoveryFails = false;
  const readers = {
    repo: async () => { if (discoveryFails) throw new Error("discovery failed"); throw noGitWorldError("/outside"); },
    world: async (input: unknown) => { worlds.push(input); return { root: null }; },
    counts: async (_scope: unknown, options: unknown) => { callers.push(options); const read = deferred<unknown>(); reads.push(read); return await read.promise; },
  } as unknown as Readers;
  const f = fixture(readers);
  const old = f.context("tui", "/old", "old-session");
  f.emit("session_start", old);
  await flush();
  assert.deepEqual(worlds, [{ cwd: "/old" }]);
  f.emit("agent_settled", old); f.emit("agent_settled", old); f.emit("agent_settled", old);
  assert.equal(reads.length, 1);
  reads[0]!.resolve(report(3, absent, 1));
  await flush();
  assert.equal(reads.length, 2);
  const current = f.context("tui", "/new", "new-session");
  f.emit("session_start", current);
  await flush();
  assert.equal(reads.length, 3);
  assert.deepEqual(callers, ["old-session", "old-session", "new-session"].map((id) => ({
    akumaCaller: { kind: "external", integration: "pi", id },
  })));
  const before = f.writes.length;
  reads[1]!.resolve(report(99, absent, 99));
  await flush();
  assert.equal(f.writes.length, before);
  reads[2]!.resolve(report(1, absent, 2));
  await flush();
  assert.deepEqual(f.writes.at(-1), ["keiyaku", "aku 1 running · kei - · debt 2 open"]);
  discoveryFails = true;
  f.emit("agent_settled", current);
  await flush();
  assert.deepEqual(f.writes.at(-1), ["keiyaku", "aku ? · kei ? · debt ?"]);
  assert.equal(worlds.length, 3);
  discoveryFails = false;
  f.emit("agent_settled", current);
  await flush();
  assert.equal(reads.length, 4);
  f.emit("session_shutdown", current);
  f.emit("session_shutdown", current);
  const closed = f.writes.length;
  reads[3]!.resolve(report(7, absent, 8));
  await flush();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(f.writes.length, closed);
  assert.equal(reads.length, 4);
});
