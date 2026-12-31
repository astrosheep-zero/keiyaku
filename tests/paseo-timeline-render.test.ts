import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { modelOutputSchemas } from "../src/library/model-tools.js";
import {
  buildKeiyakuToolCard,
  KEIYAKU_TOOL_KIND,
  KEIYAKU_TOOL_VERSION,
  keiyakuToolCardSchema,
  normalizeKeiyakuToolName,
} from "../plugins/paseo/plugin/shared/timeline-tool.js";
import { keiyakuToolTimelineTransformer } from "../plugins/paseo/plugin/client/transform.js";
import { createKanshiStore, type KanshiStoreClient } from "../plugins/paseo/plugin/client/kanshi-store.js";
import type { CountsEvent, KanshiBoardData } from "../plugins/paseo/plugin/shared/kanshi-rpc.js";

const nodeRequire = createRequire(import.meta.url);
const PLUGIN_DIRECTORY = resolve("plugins/paseo/plugin");

function completedTool(name: string, input: Record<string, unknown>, output: unknown) {
  return { type: "tool_call" as const, callId: name, name, status: "completed" as const, error: null,
    detail: { type: "unknown" as const, input, output } };
}

function completedCard(name: string, input: Record<string, unknown>, output: unknown) {
  return buildKeiyakuToolCard(completedTool(name, input, output), "complete");
}

function completedShell(command: string, output: string, exitCode = 0) {
  return { type: "tool_call" as const, callId: "shell-1", name: "bash", status: "completed" as const, error: null,
    detail: { type: "shell" as const, command, output, exitCode } };
}

async function loadPaseoCompiler() {
  const serverDirectory = dirname(nodeRequire.resolve("@getpaseo/server"));
  return (await import(pathToFileURL(join(serverDirectory, "plugins/compiler.js")).href)) as {
    compilePlugin(entries: { client: string; server: string }): Promise<{
      clientBundle: string | null;
      serverBundle: string | null;
    }>;
  };
}

test("normalizeKeiyakuToolName handles Pi, Claude MCP, and Codex naming while ignoring non-Keiyaku tools", () => {
  assert.equal(normalizeKeiyakuToolName("keiyaku_spawn"), "spawn");
  assert.equal(normalizeKeiyakuToolName("keiyaku_debt_add"), "debt.add");
  assert.equal(normalizeKeiyakuToolName("mcp__keiyaku__verify"), "verify");
  assert.equal(normalizeKeiyakuToolName("mcp__keiyaku__debt_update"), "debt.update");
  assert.equal(normalizeKeiyakuToolName("keiyaku.status"), "status");
  assert.equal(normalizeKeiyakuToolName("keiyaku.debt.add"), "debt.add");
  assert.equal(normalizeKeiyakuToolName("keiyaku/wait"), "wait");
  assert.equal(normalizeKeiyakuToolName("keiyaku_tools.amend"), "amend");
  assert.equal(normalizeKeiyakuToolName("keiyaku_tools.tell"), "tell");
  assert.equal(normalizeKeiyakuToolName("mcp__keiyaku_tools__debt_update"), "debt.update");

  assert.equal(normalizeKeiyakuToolName("bash"), null);
  assert.equal(normalizeKeiyakuToolName("mcp__square__express"), null);
  assert.equal(normalizeKeiyakuToolName("keiyaku_unknown_verb"), null);
});

test("shell receipts keep plain CLI text literal and preserve the exit status", () => {
  const id = "kei/demo-1234";
  const command = `keiyaku -C /repo --repo=/checkout deliver ${id} --dry-run`;
  const output = "delivered kei/unrelated-4321\n  placed -> main";
  const card = buildKeiyakuToolCard(completedShell(command, output), "complete");
  assert.equal(card?.title, "deliver (dry-run)");
  assert.equal(card.copyId, id);
  assert.equal(card.body, output);
  assert.equal(card.status, "completed");
  assert.deepEqual(card.badges, []);
  const failed = buildKeiyakuToolCard(completedShell(command, output, 1), "complete");
  assert.equal(failed?.status, "failed");
  assert.equal(failed.body, output);
});

test("shell cards enrich captured CLI JSON and leave compound and help calls native", () => {
  const id = "kei/demo-1234";
  const output = JSON.stringify({
    kind: "accepted", contractId: id, snapshot: "a".repeat(40), verdict: "satisfied",
    checks: [{ index: 1, requirement: "npm test", admission: "admitted", status: "satisfied" }],
  });
  const card = buildKeiyakuToolCard(completedShell(`keiyaku --repo /repo verify --json ${id}`, output), "complete");
  assert.equal(card?.copyId, id);
  assert.equal(card.summary, "1/1 passed");
  assert.equal(card.body, output);
  for (const command of ["npm test && keiyaku status", "keiyaku status --help", "kei debt doctor"]) {
    assert.equal(buildKeiyakuToolCard(completedShell(command, ""), "complete"), null);
  }
  for (const [command, verb, target] of [
    ['keiyaku debt add "Follow up"', "debt.add", "Follow up"],
    ["kei debt update debt/follow-up --state done", "debt.update", "debt/follow-up"],
  ] as const) {
    const card = buildKeiyakuToolCard(completedShell(command, ""), "complete");
    assert.equal(card?.verb, verb);
    assert.equal(card.target, target);
  }
});

test("Antigravity MCP cards unwrap only Keiyaku calls and preserve the native tool result", () => {
  const card = (ServerName: string, ToolName: string, Arguments: Record<string, string> = {}, output = "worker status") => buildKeiyakuToolCard({
    type: "tool_call", callId: "step-2", name: "call_mcp_tool", status: "completed", error: null,
    detail: { type: "unknown", input: { ServerName, ToolName, Arguments }, output },
  }, "complete");
  const status = card("keiyaku_tools", "status", { selector: "aku/worker/1234abcd" });
  assert.equal(status?.verb, "status");
  assert.equal(status?.copyId, "aku/worker/1234abcd");
  assert.equal(status?.body, "worker status");
  const region = card("keiyaku_tools", "region", { selector: "kei/ui/1234" }, "kei/ui/1234\n  src/**\n  overlap  none");
  assert.equal(region?.verb, "region");
  assert.equal(region?.target, "kei/ui/1234");
  assert.equal(region?.copyId, "kei/ui/1234");
  const regionShared = buildKeiyakuToolCard({
    type: "tool_call", callId: "step-2b", name: "keiyaku_region", status: "completed", error: null,
    detail: { type: "unknown", input: { shared: true }, output: "region  none" },
  }, "complete");
  assert.equal(regionShared?.target, null);
  assert.equal(regionShared?.subtitle, "shared");
  const historyCard = buildKeiyakuToolCard({
    type: "tool_call", callId: "step-2c", name: "keiyaku_history", status: "completed", error: null,
    detail: { type: "unknown", input: { selector: "@worker", item: "answer" }, output: "final answer" },
  }, "complete");
  assert.equal(historyCard?.target, "@worker");
  assert.equal(historyCard?.subtitle, "answer");
  const forkCard = buildKeiyakuToolCard({
    type: "tool_call", callId: "step-2d", name: "keiyaku_fork", status: "completed", error: null,
    detail: {
      type: "unknown",
      input: { selector: "@src", alias: "@branch", prompt: "Try B" },
      output: {
        content: [{ type: "text", text: "✓ forked aku/worker/2222bbbb (@branch)" }],
        structuredContent: {
          kind: "forked",
          childAkumaId: "aku/worker/2222bbbb",
          parentAkumaId: "aku/worker/1111aaaa",
          alias: "@branch",
          turn: "turn/1",
        },
      },
    },
  }, "complete");
  assert.equal(forkCard?.target, "@branch");
  assert.equal(forkCard?.copyId, "aku/worker/2222bbbb");
  assert.equal(forkCard?.subtitle, "aku/worker/2222bbbb · from aku/worker/1111aaaa");
  assert.ok(forkCard?.badges.some((b) => b.label === "turn/1"));
  assert.ok(forkCard?.badges.some((b) => b.label === "forked" && b.tone === "success"));
  const tellCard = buildKeiyakuToolCard({
    type: "tool_call",
    callId: "step-2e",
    name: "keiyaku_tell",
    status: "completed",
    error: null,
    detail: {
      type: "unknown",
      input: { selector: "@clean-e", prompt: "Finish verifying the remaining two files." },
      output: {
        content: [{ type: "text", text: "✓ told aku/elite/b4fc7a8f (@clean-e)" }],
        structuredContent: {
          kind: "told",
          akumaId: "aku/elite/b4fc7a8f",
          tellId: "fbcf1739-8ccb-49ca-8183-634b003756fd",
        },
      },
    },
  }, "complete");
  assert.equal(tellCard?.target, "@clean-e");
  assert.equal(tellCard?.copyId, "aku/elite/b4fc7a8f");
  assert.equal(tellCard?.subtitle, "aku/elite/b4fc7a8f");
  assert.equal(tellCard?.summary, "Finish verifying the remaining two files.");
  assert.ok(tellCard?.badges.some((b) => b.label === "told" && b.tone === "success"));
  const receipt = "spawned aku/worker/1234abcd";
  const spawn = card("keiyaku_tools", "spawn", { akumaName: "worker", prompt: "Check the patch" }, receipt);
  assert.equal(spawn?.prompt, "Check the patch");
  assert.equal(spawn?.body, receipt);
  assert.equal(card("keiyaku", "debt_add")?.verb, "debt.add");
  assert.equal(card("square_tools", "status"), null);
  assert.equal(card("keiyaku_tools", "unknown"), null);
});

test("keiyakuToolTimelineTransformer projects structuredContent, streaming calls, and errors across providers", () => {
  const nonKeiyaku = keiyakuToolTimelineTransformer.transform({
    item: {
      type: "tool_call",
      callId: "call-0",
      name: "read",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: { path: "README.md" }, output: "ok" },
    },
    phase: "complete",
  });
  assert.equal(nonKeiyaku, undefined);

  // Pi running dispatch call
  const runningSpawn = keiyakuToolTimelineTransformer.transform({
    item: {
      type: "tool_call",
      callId: "call-1",
      name: "keiyaku_spawn",
      status: "running",
      error: null,
      detail: {
        type: "unknown",
        input: { akumaName: "coder", alias: "@dev", contract: "kei/ui/1234", prompt: "Build the card component" },
        output: null,
      },
    },
    phase: "streaming",
  });
  assert.ok(runningSpawn);
  assert.equal(runningSpawn.items.length, 1);
  const spawnItem = runningSpawn.items[0]!;
  assert.equal(spawnItem.kind, KEIYAKU_TOOL_KIND);
  assert.equal(spawnItem.version, KEIYAKU_TOOL_VERSION);
  const spawnData = keiyakuToolCardSchema.parse(spawnItem.data);
  assert.equal(spawnData.archetype, "dispatch");
  assert.equal(spawnData.status, "running");
  assert.equal(spawnData.phase, "streaming");
  assert.equal(spawnData.target, "@dev (coder)");
  assert.equal(spawnData.copyId, "kei/ui/1234");
  assert.equal(spawnData.prompt, "Build the card component");

  const contractId = "kei/ui-1234";
  const requirement = "verification:abcdef1";
  const receipt = "✓ verified kei/ui-1234";
  const verify = completedCard("mcp__keiyaku__verify", { selector: contractId }, {
    content: [{ type: "text", text: receipt }],
    structuredContent: modelOutputSchemas.verify.parse({
      kind: "accepted", contractId, verdict: "unsatisfied", placed: false, reason: "gates-unsatisfied",
      checks: [
        { index: 1, requirement, status: "satisfied", admission: "admitted" },
        { index: 2, requirement: "verification:abcdef2", status: "unsatisfied", admission: "unrecorded",
          retainedPath: "/tmp/check-2", summary: "test failed" },
      ],
      unmet: [{ gate: "verified", index: 3, requirement: "verification:abcdef3", state: "stale",
        priorVerdict: "satisfied", staleReason: "snapshot-changed" }],
    }),
  });
  assert.ok(verify);
  assert.equal(verify.copyId, contractId);
  assert.equal(verify.body, receipt);
  assert.equal(verify.summary, "1/2 passed · 1 unmet");
  assert.deepEqual(verify.rows.map(({ label, state, detail }) => [label, state, detail]), [
    [`#1 · ${requirement}`, "satisfied", "admitted"],
    ["#2 · verification:abcdef2", "unsatisfied", "unrecorded · test failed · /tmp/check-2"],
    ["verified · #3 · verification:abcdef3", "stale", "snapshot-changed · prior: satisfied"],
  ]);
  const blocked = completedCard("keiyaku_verify", { selector: contractId }, {
    structuredContent: modelOutputSchemas.verify.parse({
      kind: "accepted", contractId, verdict: "satisfied", placed: false, reason: "prerequisites-unsatisfied",
      checks: [{ index: 1, requirement, status: "satisfied", admission: "reused" }],
      blockedBy: [{ contractId: "kei/first-4321", state: "active" }],
    }),
  });
  assert.equal(blocked?.summary, "1/1 passed · 1 blocking");
  assert.equal(blocked.rows[1]?.id, "kei/first-4321");
  assert.equal(blocked.rows[1]?.state, "active");

  // Preserve input and receipt independently.
  const bindCard = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "call-4",
      name: "keiyaku_bind",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { terms: "# Clarify Model Tool Descriptions\n\n## Objective\nUpdate prose." },
        output: {
          content: [{ type: "text", text: "✓ bound kei/sample-d386 -> main" }],
          structuredContent: {
            kind: "accepted",
            contractId: "kei/sample-d386",
            target: "refs/heads/main",
            worktreePath: "/Users/example/repo/.keiyaku/wt/henhouse",
          },
        },
      },
    },
    "complete",
  );
  assert.ok(bindCard);
  assert.equal(bindCard.target, "Clarify Model Tool Descriptions");
  assert.equal(bindCard.subtitle, "kei/sample-d386 · wt/henhouse");
  assert.ok(bindCard.badges.some((b) => b.label === "→ main"));
  assert.match(bindCard.prompt ?? "", /^# Clarify Model Tool Descriptions/u);
  assert.equal(bindCard.body, "✓ bound kei/sample-d386 -> main");

});

test("buildKeiyakuToolCard consumes Pi details, falls back cleanly to plain text, and extracts errors", () => {
  // Pi details badges, summary, target, and preview rows flow directly without text parsing
  const fromDetails = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "d-1",
      name: "keiyaku_status",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { selector: "kei/sample-d386" },
        output: {
          content: [{ type: "text", text: "raw status body" }],
          details: {
            disposition: "ok",
            verb: "status",
            archetype: "observe",
            target: "kei/sample-d386",
            summary: "Clarify Model Tool Descriptions · -> main",
            badges: [
              { label: "bound", tone: "accent" },
              { label: "review:unsatisfied", tone: "error" },
            ],
            preview: ["aku/review/50a5c25b · running"],
          },
          isError: false,
        },
      },
    },
    "complete",
  );
  assert.ok(fromDetails);
  assert.equal(fromDetails.target, "kei/sample-d386");
  assert.equal(fromDetails.summary, "Clarify Model Tool Descriptions · -> main");
  assert.deepEqual(fromDetails.badges, [
    { label: "bound", tone: "accent" },
    { label: "review:unsatisfied", tone: "danger" },
  ]);
  assert.equal(fromDetails.rows[0]?.label, "aku/review/50a5c25b · running");
  assert.equal(fromDetails.rows[0]?.id, null);

  const text = "× review usage\n  reason  an explicit full contract selector is required";
  const failed = buildKeiyakuToolCard({
    ...completedTool("keiyaku_review", { summary: "Findings" }, null), status: "failed",
    error: { content: [{ type: "text", text }], details: { disposition: "usage" } },
  }, "complete");
  assert.equal(failed?.error, "× review usage");
  assert.equal(failed.body, text);
  assert.deepEqual(failed.badges, [{ label: "usage", tone: "danger" }]);
});

test("plain mutation cards preserve inputs and receipts without inferring placement or warnings", () => {
  const selector = "kei/demo-1234";
  const receiptTail = "\n  placed -> main\n  warning\n  target-checkout-retained: /repo";
  for (const [verb, args, head, prompt] of [
    ["deliver", { dryRun: true, message: "Ship fixes" }, "✓ delivered", "Ship fixes"],
    ["review", { summary: "Findings" }, "✓ reviewed · satisfied", "Findings"],
    ["amend", { edits: [{ old: "old", new: "new" }] }, "✓ amended", "- old\n+ new"],
  ] as const) {
    const text = `${head}  ${selector}${receiptTail}`;
    const card = completedCard(`keiyaku_${verb}`, { selector, ...args }, text);
    assert.ok(card);
    assert.equal(card.title, verb === "deliver" ? "deliver (dry-run)" : verb);
    assert.equal(card.target, selector);
    assert.equal(card.copyId, selector);
    assert.equal(card.summary, `${head} ${selector}`);
    assert.equal(card.prompt, prompt);
    assert.equal(card.body, text);
    assert.deepEqual(card.rows, []);
    assert.deepEqual(card.badges, []);
  }
});

test("plain observations keep literal result text in the drawer, including Wait", () => {
  for (const [verb, input, text, kind, title] of [
    ["kanshi", {}, "CONTRACTS  3\n  kei/alpha-1111", "receipt", "kanshi"],
    ["show", { selector: "kei/alpha-1111" }, "# Contract\n\nTerms", "document", "show"],
    ["history", { selector: "@worker", item: "3" }, "history  aku/worker/1234abcd\n  #3 tell", "receipt", "history #3"],
    ["wait", { selectors: ["@worker"] }, "⧗ aku/worker/1234abcd  running turn/8\n  ? run (bash) 10\n    $ npm test", "output", "wait"],
  ] as const) {
    const card = completedCard(`keiyaku_${verb}`, input, text);
    assert.ok(card);
    assert.equal(card.title, title);
    assert.equal(card.summary, null);
    assert.equal(card.body, text);
    assert.equal(card.bodyKind, kind);
    assert.deepEqual(card.rows, []);
    assert.deepEqual(card.badges, []);
    assert.equal(card.copyId, verb === "show" ? "kei/alpha-1111" : null);
  }
});

test("structured Wait shows recent activity and independently identified report text", () => {
  const id = "aku/worker/1234abcd";
  const recent = ["#11: ? read a.ts", "#12: ! npm test exited 1"];
  const report = { report: "report/1", text: "Finished **some** checks." };
  // Codex can carry the same structured result as JSON text.
  const card = completedCard("keiyaku.wait", { selectors: ["@worker"] }, JSON.stringify(modelOutputSchemas.wait.parse({
    kind: "wait", members: [{ kind: "akuma", id, alias: "@worker", state: "running", turn: "turn/4", recent, report }],
  })));
  assert.ok(card);
  assert.equal(card.copyId, id);
  assert.equal(card.summary, "1 running");
  const [worker] = card.rows;
  assert.equal(worker?.label, "@worker");
  assert.equal(worker?.state, "running · turn/4");
  assert.match(worker?.detail ?? "", /report\/1/u);
  assert.equal(worker?.markdown, report.text);
  assert.deepEqual(worker?.activity, recent);
  assert.equal(card.body, null);
});

test("plain Tell with wait preserves its receipt and does not claim an observed answer", () => {
  const prompt = "Summarize\n\n- include checks";
  const text = "✓ told aku/worker/abcd1234 (@scout) · turn/4\n  done\n  **All green.**\n  - checked 2 files";
  const card = completedCard("keiyaku_tools.tell", { selector: "@scout", prompt, wait: "2m" }, text);
  assert.equal(card?.target, "@scout");
  assert.equal(card.copyId, null);
  assert.deepEqual(card.badges, []);
  assert.equal(card.summary, "Summarize - include checks");
  assert.equal(card.prompt, prompt);
  assert.equal(card.body, text);
  assert.equal(card.bodyKind, "receipt");
});

test("completed dispatch with no receipt or unavailable output claims no admission", () => {
  for (const verb of ["tell", "spawn", "fork"]) {
    for (const output of [undefined, "output unavailable"]) {
      const card = completedCard(`keiyaku_${verb}`, { selector: "@worker", prompt: "Check it" }, output);
      assert.equal(card?.body, output ?? null);
      assert.deepEqual(card.badges, []);
      assert.equal(card.copyId, null);
    }
  }
});

test("structured Contract status shows Akuma life, prerequisites and explicit target lag", () => {
  const id = "kei/demo-1234";
  const status = (behind: 0 | 2 | "unknown") => completedCard("keiyaku_status", { selector: id }, {
    structuredContent: modelOutputSchemas.status.parse({
      kind: "contract", id, phase: "bound", worktreeState: "clean", behind,
      akumas: [
        { id: "aku/worker/1111abcd", aliases: ["@worker"], life: "running" },
        { id: "aku/worker/2222abcd", life: "hung" },
        { id: "aku/worker/3333abcd", life: "stranded" },
        { id: "aku/worker/4444abcd", life: "asleep" },
      ],
      blockedBy: [{ contractId: "kei/first-4321", state: "abandoned" }],
      ...(behind === 2 ? { detail: "warning: checkout retained: edits" } : {}),
    }),
  });
  const card = status(0);
  assert.ok(card);
  assert.deepEqual(card.rows.map(({ label, state, tone }) => [label, state, tone]), [
    ["kei/first-4321", "abandoned", "danger"],
    ["@worker", "running", "success"],
    ["aku/worker/2222abcd", "hung", "warning"],
    ["aku/worker/3333abcd", "stranded", "danger"],
    ["aku/worker/4444abcd", "asleep", "muted"],
  ]);
  assert.deepEqual(card.badges.map((b) => b.label), ["bound", "blocked"]);
  const behind = status(2);
  assert.ok(behind);
  assert.ok(behind.badges.some((b) => b.label === "behind 2" && b.tone === "warning"));
  assert.equal(behind.summary, "warning: checkout retained: edits");
  assert.ok(status("unknown")?.badges.some((b) => b.label === "lag unknown"));
});

test("structured Reconcile keeps contract warnings beside independent Heart upgrades", () => {
  const card = completedCard("keiyaku_reconcile", {}, { structuredContent: modelOutputSchemas.reconcile.parse({
    kind: "world", upgradedHearts: 2,
    contracts: [{ contractId: "kei/demo-1234", warnings: ["Checkout retained"] }],
  }) });
  assert.equal(card?.summary, "2 Hearts upgraded · Checkout retained");
  assert.deepEqual(card.badges, [{ label: "warning", tone: "warning" }]);
  assert.equal(card.rows[0]?.id, "kei/demo-1234");
  assert.equal(card.rows[0]?.detail, "Checkout retained");
});

const observedTell = completedTool("keiyaku_tools.tell", { selector: "@scout", prompt: "Summarize", wait: "2m" }, {
  structuredContent: {
    kind: "told", akumaId: "aku/worker/abcd1234", turn: "turn/4",
    outcome: { turn: "turn/4", state: "done", answer: "**All green.**\n- checked 2 files" },
  },
});

test("Paseo bundles both entries and registers a renderable timeline contribution", async (t) => {
  const { compilePlugin } = await loadPaseoCompiler();
  const { clientBundle, serverBundle } = await compilePlugin({
    client: join(PLUGIN_DIRECTORY, "index.client.tsx"),
    server: join(PLUGIN_DIRECTORY, "index.server.ts"),
  });
  assert.ok(typeof clientBundle === "string" && clientBundle.includes("keiyaku-tool"));
  assert.ok(typeof serverBundle === "string" && serverBundle.length > 0);

  const factory = globalThis.eval(clientBundle) as (require: (name: string) => unknown) => {
    default: (client: unknown) => () => void;
  };
  const zod = await import("zod");
  const plugin = await import("@getpaseo/plugin");
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let state: unknown[] = [], cursor = 0;
  let openAgent: ((id: string) => void) | undefined;
  const resetOpenAgent = () => { openAgent = undefined; };
  const readOpenAgent = () => openAgent;
  let activeCleanup: (() => void) | undefined;
  const mod = factory((name) => {
    if (name === "zod") return zod;
    if (name === "@getpaseo/plugin") return plugin;
    if (name === "@getpaseo/plugin/client") return {
      useAgent: () => null,
      useWorkspace: () => "/workspace",
      useWorkspaceLayout: () => ({ open() {} }),
    };
    if (name === "react") return {
      useCallback: (fn: unknown) => fn,
      useEffect: () => {},
      useRef: (current: unknown) => ({ current }),
      useMemo: (fn: () => unknown) => fn(),
      useState(initial: unknown) {
        const slot = cursor++;
        if (!(slot in state)) state[slot] = initial;
        return [state[slot], (next: unknown) => { state[slot] = next; }];
      },
      useSyncExternalStore(subscribe: (listener: () => void) => () => void, getSnapshot: () => unknown) {
        if (!activeCleanup) activeCleanup = subscribe(() => {});
        return getSnapshot();
      },
    };
    if (name === "react/jsx-runtime") {
      const jsx = (type: unknown, props: { children?: unknown; header?: unknown; text?: unknown; expanded?: boolean;
        onOpenAgent?: (id: string) => void }) => {
        if (type === "ComposerPill") return props;
        if (typeof type === "function" && type.name === "KanshiBoardView") openAgent = props.onOpenAgent;
        const { children, header, text, expanded } = props;
        return header === undefined ? (children ?? text) : expanded ? [header, children] : header;
      };
      return { jsx, jsxs: jsx, Fragment: Symbol("Fragment") };
    }
    if (name === "react-native") return { View: "View", Text: "Text", Pressable: "Pressable", ScrollView: "ScrollView" };
    if (name === "@getpaseo/plugin/client/ui") return { ComposerPill: "ComposerPill", Icon: "Icon", ScrollView: "ScrollView" };
    throw new Error(`Unexpected client runtime require: ${name}`);
  });
  const added: string[] = [], removed: string[] = [];
  const track = (kind: string) => { added.push(kind); return () => { removed.push(kind); }; };
  const transformers: (typeof keiyakuToolTimelineTransformer)[] = [];
  const renderers: { Component(props: unknown): unknown }[] = [];
  let pill!: { Component(props: unknown): { label: string; onPress(): void } | null };
  let panel!: { Component(props: unknown): unknown };
  interface MockSub {
    publish(event: CountsEvent): void;
    close(error?: Error): void;
    released: boolean;
  }
  const subscriptions: MockSub[] = [];
  const boardPayload: KanshiBoardData = {
    present: true,
    observedAt: "2026-12-31T00:00:00.000Z",
    contracts: { status: "ok", total: 0, warnings: [], rows: [] },
    akumas: { status: "ok", warnings: [], rows: [] },
    debts: { status: "ok", warnings: [], rows: [] },
  };
  let boardCalls = 0;
  const cleanup = mod.default({
    addTimelineTransformer(contribution: typeof keiyakuToolTimelineTransformer) {
      transformers.push(contribution);
      return track("transformer");
    },
    addTimelineRenderer(contribution: (typeof renderers)[number]) {
      renderers.push(contribution);
      return track("renderer");
    },
    addComposerPillItem(contribution: typeof pill) {
      pill = contribution;
      return track("pill");
    },
    addWorkspacePanel(contribution: typeof panel) {
      panel = contribution;
      return track("panel");
    },
    addCommandCenterItem: () => track("command"),
    subscribe(contract: { name: string }, input: unknown, onEvent: (event: CountsEvent) => void,
      options?: { onClosed?: (closed: { error?: Error }) => void }) {
      assert.equal(contract.name, "keiyaku.kanshi.counts.watch");
      assert.deepEqual(input, { cwd: "/workspace" });
      const sub: MockSub = {
        publish: onEvent,
        close(error?: Error) { options?.onClosed?.(error ? { error } : {}); },
        released: false,
      };
      subscriptions.push(sub);
      const handle = Object.assign(() => { sub.released = true; }, {
        ready: Promise.resolve(),
        async release() { sub.released = true; },
      });
      return handle;
    },
    async rpc(contract: { name: string }, input: unknown) {
      assert.equal(contract.name, "keiyaku.kanshi.board");
      assert.deepEqual(input, { cwd: "/workspace" });
      boardCalls += 1;
      return boardPayload;
    },
  });
  assert.deepEqual(added.sort(), ["command", "panel", "pill", "renderer", "transformer"]);
  const item = transformers[0]?.transform({ item: observedTell, phase: "complete" })?.items[0];
  assert.ok(item);
  const expanded = renderers[0]!.Component({
    item, theme: { colors: { background: "#fff" } }, layout: { platform: "web", compact: false }, defaultExpanded: true,
  });
  assert.match(JSON.stringify(expanded), /"Prompt".*Summarize.*"Answer".*\*\*All green\.\*\*/u);
  const shell = completedShell("cd /repo && env MODE=quiet kei tell @scout - <<'EOF'\nCheck it\n\n- run tests\nEOF", "told @scout");
  const shellItem = transformers[0]?.transform({ item: shell, phase: "complete" })?.items[0];
  const shellCard = shellItem?.type === "plugin" ? keiyakuToolCardSchema.parse(shellItem.data) : null;
  assert.equal(shellCard?.target, "@scout");
  assert.equal(shellCard.prompt, "Check it\n\n- run tests");
  assert.equal(shellCard.body, "told @scout");
  const props = { theme: { colors: { background: "#fff" } }, layout: { platform: "web", compact: true } };
  let popover!: (props: unknown) => void;
  const renderPill = () => {
    cursor = 0;
    state = [];
    return pill.Component({ ...props, openPopover: (component: typeof popover) => { popover = component; } });
  };
  const unmountSurface = () => {
    activeCleanup?.();
    activeCleanup = undefined;
  };
  const counts = (runningAkumas: number) => ({ present: true, contracts: 0, runningAkumas, debts: 0 });
  assert.equal(renderPill(), null);
  assert.equal(subscriptions.length, 1);
  subscriptions[0]!.publish(counts(2));
  const capsule = renderPill();
  assert.equal(capsule?.label, "2 live");
  capsule.onPress();
  // Unmount and remount within the grace window keeps the live subscription and paints immediately.
  unmountSurface();
  t.mock.timers.tick(1_000);
  assert.equal(subscriptions[0]!.released, false);
  assert.equal(renderPill()?.label, "2 live");
  assert.equal(subscriptions.length, 1);
  // Leaving past the grace window releases the subscription, while keeping last-seen paint for reconnect.
  unmountSurface();
  t.mock.timers.tick(5_000);
  assert.equal(subscriptions[0]!.released, true);
  assert.equal(renderPill()?.label, "2 live", "last observed counts paint immediately while reconnecting");
  assert.equal(subscriptions.length, 2);
  subscriptions[1]!.publish(counts(3));
  assert.equal(renderPill()?.label, "3 live");
  // Any live failure or close clears cached success and surfaces "!" without resurrecting stale counts.
  subscriptions[1]!.publish({ error: "unreadable" });
  assert.equal(renderPill()?.label, "!");
  subscriptions[1]!.publish(counts(4));
  assert.equal(renderPill()?.label, "4 live");
  subscriptions[1]!.close();
  assert.equal(renderPill()?.label, "!");
  unmountSurface();
  assert.equal(renderPill(), null, "reconnect after failure waits for fresh counts rather than resurrecting old success");
  assert.equal(subscriptions.length, 3);
  unmountSurface();
  t.mock.timers.tick(5_000);
  // Popover and workspace panel share one cached board entry across handoff.
  const actions: string[] = [];
  for (const navigation of [undefined, { openAgent: ({ agentId }: { agentId: string }) => actions.push(agentId) }]) {
    resetOpenAgent();
    cursor = 0;
    state = [];
    popover({ ...props, navigation, close: () => actions.push("close") });
    await Promise.resolve();
    cursor = 0;
    state = [];
    popover({ ...props, navigation, close: () => actions.push("close") });
    assert.equal(typeof readOpenAgent(), navigation ? "function" : "undefined");
    readOpenAgent()?.("child");
    unmountSurface();
  }
  assert.equal(boardCalls, 1, "popover reopen within freshness window reuses the shared board snapshot");
  resetOpenAgent();
  cursor = 0;
  state = [];
  panel.Component({ ...props, navigation: { openAgent: ({ agentId }: { agentId: string }) => actions.push(`panel:${agentId}`) } });
  assert.equal(typeof readOpenAgent(), "function", "workspace panel immediately renders the cached board from popover");
  readOpenAgent()?.("child");
  assert.equal(boardCalls, 1);
  unmountSurface();
  assert.deepEqual(actions, ["close", "child", "panel:child"]);
  cleanup();
  assert.deepEqual(removed.sort(), added);
});

test("createKanshiStore shares board revalidation, surfaces errors honestly, and bounds idle LRU entries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let clock = 1_000;
  let boardSeq = 0;
  let failNextBoard = false;
  const subHandles: { cwd: string; released: boolean; publish(event: CountsEvent): void }[] = [];
  const makeBoard = (total: number): KanshiBoardData => ({
    present: true,
    observedAt: `2026-12-31T00:00:0${total}.000Z`,
    contracts: { status: "ok", total, warnings: [], rows: [] },
    akumas: { status: "ok", warnings: [], rows: [] },
    debts: { status: "ok", warnings: [], rows: [] },
  });
  const client: KanshiStoreClient = {
    subscribe(_contract, input, onEvent) {
      const rec = { cwd: (input as { cwd: string }).cwd, released: false, publish: onEvent as (event: CountsEvent) => void };
      subHandles.push(rec);
      return Object.assign(() => { rec.released = true; }, {
        ready: Promise.resolve(),
        async release() { rec.released = true; },
      });
    },
    rpc: (async () => {
      boardSeq += 1;
      if (failNextBoard) throw new Error("board failed");
      return makeBoard(boardSeq);
    }) as KanshiStoreClient["rpc"],
  };
  const store = createKanshiStore(client, {
    countsGraceMs: 5_000,
    boardGraceMs: 3_000,
    boardPollMs: 15_000,
    boardFreshMs: 3_000,
    maxEntries: 2,
    now: () => clock,
  });
  t.after(() => store.dispose());

  // Board cache renders cached data while revalidating after freshness window, and clears data on failure.
  const unsub1 = store.subscribeBoard("/w1", () => {});
  await Promise.resolve();
  assert.equal(store.getBoardSnapshot("/w1").data?.contracts.total, 1);
  assert.equal(boardSeq, 1);
  unsub1();
  t.mock.timers.tick(3_000);
  clock += 4_000;
  const unsub2 = store.subscribeBoard("/w1", () => {});
  assert.equal(store.getBoardSnapshot("/w1").data?.contracts.total, 1, "cached board stays visible while refreshing");
  assert.equal(store.getBoardSnapshot("/w1").fetching, true);
  await Promise.resolve();
  assert.equal(store.getBoardSnapshot("/w1").data?.contracts.total, 2);
  failNextBoard = true;
  store.refreshBoard("/w1");
  await Promise.resolve();
  assert.equal(store.getBoardSnapshot("/w1").data, undefined, "failed board refresh never preserves stale data");
  assert.equal(store.getBoardSnapshot("/w1").error, "board failed");
  unsub2();
  t.mock.timers.tick(3_000);

  // Idle counts entries follow LRU cap without evicting active workspaces.
  const counts = (n: number): CountsEvent => ({ present: true, contracts: n, runningAkumas: 0, debts: 0 });
  const a = store.subscribeCounts("/a", () => {});
  subHandles.at(-1)!.publish(counts(1));
  const b = store.subscribeCounts("/b", () => {});
  subHandles.at(-1)!.publish(counts(2));
  a();
  t.mock.timers.tick(5_000); // /a becomes idle
  const c = store.subscribeCounts("/c", () => {});
  subHandles.at(-1)!.publish(counts(3));
  assert.equal(store.getCountsSnapshot("/a").data, undefined, "oldest idle workspace is evicted beyond maxEntries");
  assert.equal(store.getCountsSnapshot("/b").data?.contracts, 2, "active workspace stays intact");
  assert.equal(store.getCountsSnapshot("/c").data?.contracts, 3);
  b();
  c();
  store.dispose();
  assert.ok(subHandles.every((handle) => handle.released), "dispose releases all subscriptions");
});
