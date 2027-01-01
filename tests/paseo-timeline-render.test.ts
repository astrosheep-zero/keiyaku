import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { modelOutputSchemas } from "../src/library/model-tools.js";
import { buildKeiyakuToolCard, keiyakuToolCardSchema } from "../plugins/paseo/plugin/shared/timeline-tool.js";
import { keiyakuToolTimelineTransformer } from "../plugins/paseo/plugin/client/transform.js";
import { createKanshiStore, type KanshiStoreClient } from "../plugins/paseo/plugin/client/kanshi-store.js";
import type { CountsEvent, KanshiBoardData } from "../plugins/paseo/plugin/shared/kanshi-rpc.js";

function tool(name: string, input: Record<string, unknown>, output: unknown) {
  return { type: "tool_call" as const, callId: name, name, status: "completed" as const, error: null,
    detail: { type: "unknown" as const, input, output } };
}

const card = (...args: Parameters<typeof tool>) => buildKeiyakuToolCard(tool(...args), "complete");
const contractId = "kei/demo-1234";
const akumaId = "aku/worker/1234abcd";

function shell(command: string, output: string, exitCode = 0) {
  return buildKeiyakuToolCard({ ...tool("bash", {}, null), detail: { type: "shell", command, output, exitCode } }, "complete");
}

test("shell receipts keep literal text and native exit evidence; only exact invocations are enriched", () => {
  const output = "delivered kei/unrelated-4321\n  placed -> main";
  const command = `keiyaku -C /repo --repo=/checkout deliver ${contractId} --dry-run --include-dirty`;
  const receipt = shell(command, output, 19);
  assert.equal(receipt?.title, "deliver (dry-run)");
  assert.equal(receipt.copyId, contractId);
  assert.equal(receipt.subtitle, "include dirty");
  assert.equal(receipt.body, output);
  assert.equal(receipt.status, "failed");
  assert.equal(shell(command, output, 0)?.status, "completed");
  const json = JSON.stringify({ kind: "accepted", contractId, snapshot: "a".repeat(40), verdict: "satisfied",
    checks: [{ index: 1, requirement: "npm test", admission: "admitted", status: "satisfied" }] });
  assert.equal(shell(`kei verify --json ${contractId}`, json)?.summary, "1/1 passed");
  assert.equal(shell(`kei verify ${contractId}`, json)?.summary, null);
  const heredoc = shell("cd /repo && env MODE=quiet kei tell @worker - <<'EOF'\nCheck it\n\n- run tests\nEOF", "told @worker");
  assert.equal(heredoc?.target, "@worker");
  assert.equal(heredoc.prompt, "Check it\n\n- run tests");
});

test("shell cards use native command input and captured stdin", () => {
  const spawn = shell(`TARGET=${contractId}; kei spawn coder --alias worker --contract "$TARGET" - <<'EOF'
Check it
EOF`, "");
  assert.equal(spawn?.target, "@worker (coder)");
  assert.equal(spawn.subtitle, contractId);
  assert.equal(spawn.prompt, "Check it");

  const bind = shell("kei bind --target main --gates=reviewed,verified - <<'EOF'\n# Shared parser\n\n## Intent\nOne grammar.\nEOF", "");
  assert.equal(bind?.target, "Shared parser");
  assert.match(bind.subtitle ?? "", /main.*gates: reviewed, verified/u);
  assert.equal(bind.prompt, "# Shared parser\n\n## Intent\nOne grammar.");

  const review = shell(`kei review ${contractId} --satisfied --summary 'Checks passed'`, "");
  assert.equal(review?.subtitle, "satisfied");
  assert.equal(review.prompt, "Checks passed");
  assert.equal(shell("kei unsurveil @worker", "")?.title, "unsurveil");
  assert.equal(shell("kei history @worker --answer", "answer")?.bodyKind, "answer");
  const wait = shell(`kei wait --all --duration 2m @worker ${contractId}`, "");
  assert.equal(wait?.target, `@worker, ${contractId}`);
  assert.match(wait.subtitle ?? "", /all.*2m/u);

  const debt = shell("kei debt add - <<'EOF'\n# New work\n\nDetails\nEOF", "");
  assert.equal(debt?.verb, "debt.add");
  assert.equal(debt.target, "New work");
  assert.equal(shell("kei debt add - <<'EOF'\n---\ntitle: New work\n---\nDetails\nEOF", "")?.target, null);
  assert.equal(shell("kei report 'One check left'", "")?.prompt, "One check left");
  assert.equal(shell("kei --repo=/other kill @worker", "")?.target, "@worker");
});

test("amend and Debt edits preserve exact text separately from prompts and receipts", () => {
  const edits = [{ oldText: "  A\n  B\n", newText: "" }];
  const debt = "debt/demo";
  const reason = "Narrow the terms";
  const heredoc = "- <<'EOF'\n" + JSON.stringify(edits) + "\nEOF";
  for (const projected of [
    card("keiyaku_amend", { selector: contractId, reason, edits }, "receipt"),
    card("mcp__keiyaku__debt_update", { debt, edits }, "receipt"),
    shell(`kei amend ${contractId} --reason '${reason}' ${heredoc}`, "receipt"),
    shell(`kei debt update ${debt} ${heredoc}`, "receipt"),
  ]) {
    assert.ok(projected);
    assert.deepEqual(projected.edits, edits);
    assert.equal(projected.subtitle, "1 edit");
    assert.equal(projected.prompt, projected.verb === "amend" ? reason : null);
    if (projected.verb === "amend") assert.equal(projected.summary, reason);
    assert.equal(projected.body, "receipt");
  }
  assert.deepEqual(shell("kei amend --reason Correct --old A --new B", "")?.edits, [{ oldText: "A", newText: "B" }]);
  assert.equal(shell("kei abandon --reason Superseded", "receipt")?.prompt, "Superseded");
});

test("unresolved or unsupported shell calls keep the native shell block", () => {
  for (const command of [
    "npm test && keiyaku status", "kei status $UNKNOWN", 'kei tell @worker "$UNKNOWN"',
    "keiyaku status --help", "kei --version", "kei install pi", "kei debt doctor", "kei not-a-verb",
    "kei status --not-a-flag", "kei deliver --dry-run --message nope", "kei --repo= kill @worker",
  ]) {
    assert.equal(shell(command, ""), null, command);
  }
});

test("the checked-in Paseo parser and board bundles match their sources", () => {
  const check = spawnSync(process.execPath, ["scripts/build-paseo-bundles.mjs", "--check"], { encoding: "utf8" });
  if (check.error) throw check.error;
  assert.equal(check.status, 0, check.stderr);
});

test("Antigravity eager MCP names retain the canonical tool and request", () => {
  assert.equal(card("mcp_keiyaku_tools_kanshi", {}, "board")?.verb, "kanshi");
  assert.equal(card("mcp_keiyaku_tools_tell", { selector: "@worker", prompt: "Check it" }, null)?.prompt, "Check it");
  assert.equal(card("mcp_keiyaku_tools_debt_add", { title: "New work" }, null)?.target, "New work");
});

test("provider inputs preserve structure and never turn unrelated tools into Keiyaku cards", () => {
  const running = { ...tool("keiyaku_spawn", { akumaName: "coder", prompt: "Check it" }, null), status: "running" as const };
  const item = keiyakuToolTimelineTransformer.transform({ item: running, phase: "streaming" })?.items[0];
  assert.ok(item);
  const spawn = keiyakuToolCardSchema.parse(item.data);
  assert.equal(spawn.status, "running");
  assert.equal(spawn.prompt, "Check it");
  assert.deepEqual(spawn.edits, []);

  const antigravity = (ServerName: string) => card("call_mcp_tool", {
    ServerName, ToolName: "status", Arguments: { selector: akumaId },
  }, "literal Antigravity result");
  assert.equal(antigravity("keiyaku_tools")?.copyId, akumaId);
  assert.equal(antigravity("keiyaku_tools")?.body, "literal Antigravity result");
  assert.equal(antigravity("square_tools"), null);
  const mirrored = { ...tool("call_mcp_tool", { selector: akumaId }, "observed result"), metadata: { truncated: true } };
  for (const server of ["keiyaku", "keiyaku_tools"]) {
    const card = buildKeiyakuToolCard({ ...mirrored, mcp: { server, tool: "status" } }, "complete");
    assert.equal(card?.copyId, akumaId);
    assert.equal(card.body, "observed result");
    assert.ok(card.badges.some(({ label }) => label === "partial capture"));
  }
  assert.equal(buildKeiyakuToolCard({ ...mirrored, mcp: { server: "square_tools", tool: "status" } }, "complete"), null);
  assert.equal(card("keiyaku_unknown_verb", {}, null), null);

  const text = "review usage\n  reason  a full contract selector is required";
  const failed = buildKeiyakuToolCard({ ...tool("keiyaku_review", {}, null), status: "failed",
    error: { content: [{ type: "text", text }], details: { disposition: "usage" } } }, "complete");
  assert.equal(failed?.error, "review usage");
  assert.equal(failed.body, text);

  const pi = card("keiyaku_status", { selector: contractId }, {
    content: [{ type: "text", text: "native Pi body" }],
    details: { disposition: "ok", verb: "status", archetype: "observe", target: contractId,
      preview: ["worker running"], isError: false },
  });
  assert.equal(pi?.rows[0]?.label, "worker running");
  assert.equal(pi.body, "native Pi body");
});

test("plain fallback keeps the authored request and literal receipt but proves no admission or placement", () => {
  const prompt = "Ship fixes";
  const text = `delivered ${contractId}\n  placed -> main\n  warning  checkout retained`;
  const delivery = card("keiyaku_deliver", { selector: contractId, message: prompt }, text);
  assert.equal(delivery?.prompt, prompt);
  assert.equal(delivery.body, text);
  assert.deepEqual(delivery.rows, []);
  assert.deepEqual(delivery.badges, []);
  const tellText = `told ${akumaId} (@worker)\n  done\n  an apparent answer`;
  const tell = card("keiyaku_tools.tell", { selector: "@worker", prompt, wait: "2m" }, tellText);
  assert.equal(tell?.copyId, null);
  assert.equal(tell.body, tellText);
  assert.equal(tell.bodyKind, "receipt");
  assert.deepEqual(tell.badges, []);
});

test("structured dispatch cards distinguish a birth receipt from a Tell answer", () => {
  const receipt = `spawned ${akumaId}`;
  const spawn = card("keiyaku_spawn", { akumaName: "worker", prompt: "Check it" }, {
    content: [{ type: "text", text: receipt }],
    structuredContent: modelOutputSchemas.spawn.parse({ kind: "spawned", akumaId, cwd: "/repo", turn: "turn/1" }),
  });
  assert.equal(spawn?.copyId, akumaId);
  assert.equal(spawn.bodyKind, "receipt");
  assert.equal(spawn.body, receipt);

  const tell = card("keiyaku_tell", { selector: akumaId, prompt: "Explain", wait: "2m" }, {
    kind: "told", akumaId, tellId: "follow-up", outcome: { state: "done", turn: "turn/2", answer: "The answer" },
  });
  assert.equal(tell?.bodyKind, "answer");
  assert.equal(tell.body, "The answer");
});

test("structured receipts leave failed checks and explicit target lag visible", () => {
  const receipt = "verify finished";
  const verify = card("mcp__keiyaku__verify", { selector: contractId }, {
    content: [{ type: "text", text: receipt }],
    structuredContent: modelOutputSchemas.verify.parse({
      kind: "accepted", contractId, verdict: "unsatisfied", placed: false, reason: "gates-unsatisfied",
      checks: [{ index: 1, requirement: "verification:abcdef1", status: "unsatisfied", admission: "unrecorded",
        retainedPath: "/tmp/check", summary: "test failed" }],
      unmet: [{ gate: "verified", index: 2, requirement: "verification:abcdef2", state: "stale",
        priorVerdict: "satisfied", staleReason: "snapshot-changed" }],
    }),
  });
  assert.equal(verify?.body, receipt);
  assert.equal(verify.rows[0]?.state, "unsatisfied");
  assert.match(verify.rows[0]?.detail ?? "", /test failed.*\/tmp\/check/u);
  assert.equal(verify.rows[1]?.state, "stale");
  for (const [behind, label] of [[0, null], [2, "behind 2"], ["unknown", "lag unknown"]] as const) {
    const status = card("keiyaku_status", { selector: contractId }, { structuredContent: modelOutputSchemas.status.parse({
      kind: "contract", id: contractId, phase: "bound", worktreeState: "clean", behind,
      akumas: [{ id: akumaId, life: "hung" }], blockedBy: [{ contractId: "kei/first-4321", state: "abandoned" }],
      detail: "warning: checkout retained",
    }) });
    assert.equal(status?.summary, "warning: checkout retained");
    assert.equal(status.badges.find((b) => /behind|lag/u.test(b.label))?.label ?? null, label);
    assert.deepEqual(status.rows.map(({ state }) => state), ["abandoned", "hung"]);
  }
});

test("structured Reconcile preserves a Contract warning beside independent Heart upgrades", () => {
  const result = card("keiyaku_reconcile", {}, { structuredContent: modelOutputSchemas.reconcile.parse({
    kind: "world", upgradedHearts: 2, contracts: [{ contractId, warnings: ["Checkout retained"] }],
  }) });
  assert.match(result?.summary ?? "", /2 Hearts upgraded.*Checkout retained/u);
  assert.equal(result?.rows[0]?.detail, "Checkout retained");
});

test("structured Wait keeps recent activity separate from the independently identified report", () => {
  const recent = ["\u22ee 2 omitted", ...Array.from({ length: 9 }, (_, i) => `#${i + 11}: think step ${i}`), "#20: ! npm test exited 1"];
  const report = { report: "report/1", text: "Finished **some** checks." };
  const wait = card("keiyaku.wait", { selectors: ["@worker"] }, JSON.stringify(modelOutputSchemas.wait.parse({
    kind: "wait", members: [
      { kind: "akuma", id: akumaId, alias: "@worker", state: "running", turn: "turn/4", recent, report },
      { kind: "akuma", id: "aku/worker/1234dcba", state: "running", quiet: true, recent: ["#11: ? read a.ts"] },
    ],
  })));
  assert.ok(wait);
  const [worker, quiet] = wait.rows;
  assert.equal(worker?.id, akumaId);
  assert.match(quiet?.detail ?? "", /no new activity/u);
  assert.match(worker?.detail ?? "", /report\/1/u);
  assert.equal(worker?.markdown, report.text);
  assert.deepEqual(worker?.activity, recent);
});

test("Kanshi shares board revalidation, clears failed data and evicts only idle workspaces", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let clock = 1_000;
  let reads = 0;
  let failed = false;
  const handles: { released: boolean; publish(event: CountsEvent): void }[] = [];
  const client: KanshiStoreClient = {
    subscribe(_contract, _input, onEvent) {
      const handle = { released: false, publish: onEvent as (event: CountsEvent) => void };
      handles.push(handle);
      const release = () => { handle.released = true; };
      return Object.assign(release, { ready: Promise.resolve(), release: async () => release() });
    },
    rpc: (async (): Promise<KanshiBoardData> => {
      if (failed) throw new Error("board failed");
      return { present: true, observedAt: "2026-12-31T00:00:00.000Z",
        contracts: { status: "ok", total: ++reads, warnings: [], rows: [] },
        akumas: { status: "ok", warnings: [], rows: [] }, debts: { status: "ok", warnings: [], rows: [] } };
    }) as KanshiStoreClient["rpc"],
  };
  const store = createKanshiStore(client, { maxEntries: 2, now: () => clock,
    boardGraceMs: 3_000, boardFreshMs: 3_000, countsGraceMs: 5_000 });
  t.after(() => store.dispose());
  const board = () => store.getBoardSnapshot("/workspace");
  const release = store.subscribeBoard("/workspace", () => {});
  const sibling = store.subscribeBoard("/workspace", () => {});
  await Promise.resolve();
  assert.equal(board().data?.contracts.total, 1);
  assert.equal(reads, 1);
  release();
  sibling();
  t.mock.timers.tick(3_000);
  clock += 4_000;
  const reopened = store.subscribeBoard("/workspace", () => {});
  assert.equal(board().data?.contracts.total, 1);
  await Promise.resolve();
  assert.equal(board().data?.contracts.total, 2);
  failed = true;
  store.refreshBoard("/workspace");
  await Promise.resolve();
  assert.equal(board().data, undefined);
  assert.equal(board().error, "board failed");
  reopened();
  t.mock.timers.tick(3_000);

  const subscribe = (cwd: string, contracts: number) => {
    const leave = store.subscribeCounts(cwd, () => {});
    handles.at(-1)!.publish({ present: true, contracts, runningAkumas: 0, debts: 0 });
    return leave;
  };
  subscribe("/idle", 1)();
  const active = subscribe("/active", 2);
  t.mock.timers.tick(5_000);
  const fresh = subscribe("/fresh", 3);
  assert.equal(store.getCountsSnapshot("/idle").data, undefined);
  assert.equal(store.getCountsSnapshot("/active").data?.contracts, 2);
  active();
  fresh();
  store.dispose();
  assert.ok(handles.every((handle) => handle.released));
});
