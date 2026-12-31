import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  buildKeiyakuToolCard,
  KEIYAKU_TOOL_KIND,
  KEIYAKU_TOOL_VERSION,
  keiyakuToolCardSchema,
  normalizeKeiyakuToolName,
} from "../plugins/paseo/plugin/shared/timeline-tool.js";
import { keiyakuToolTimelineTransformer } from "../plugins/paseo/plugin/client/transform.js";

const nodeRequire = createRequire(import.meta.url);
const PLUGIN_DIRECTORY = resolve("plugins/paseo/plugin");

async function loadPaseoCompiler(): Promise<
  | Readonly<{
      compilePlugin(entries: { client: string | null; server: string | null }): Promise<{
        clientBundle: string | null;
        serverBundle: string | null;
      }>;
    }>
  | undefined
> {
  try {
    const serverDirectory = dirname(nodeRequire.resolve("@getpaseo/server"));
    const compiler = (await import(pathToFileURL(join(serverDirectory, "plugins/compiler.js")).href)) as {
      compilePlugin(entries: { client: string | null; server: string | null }): Promise<{
        clientBundle: string | null;
        serverBundle: string | null;
      }>;
    };
    return { compilePlugin: compiler.compilePlugin };
  } catch {
    return undefined;
  }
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

test("Antigravity MCP cards unwrap only Keiyaku calls and preserve the native tool result", () => {
  const card = (ServerName: string, ToolName: string, Arguments: Record<string, string> = {}, output = "worker status") => buildKeiyakuToolCard({
    type: "tool_call", callId: "step-2", name: "call_mcp_tool", status: "completed", error: null,
    detail: { type: "unknown", input: { ServerName, ToolName, Arguments }, output },
  }, "complete");
  const status = card("keiyaku_tools", "status", { selector: "aku/worker/1234abcd" });
  assert.equal(status?.verb, "status");
  assert.equal(status?.copyId, "aku/worker/1234abcd");
  assert.equal(status?.body, "worker status");
  const region = card("keiyaku_tools", "region", { selector: "kei/ui/1234" }, "region  kei/ui/1234  src/**");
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

  // Claude MCP completed gate call with structuredContent
  const verifyCard = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "call-2",
      name: "mcp__keiyaku__verify",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { selector: "kei/ui/1234" },
        output: {
          content: [{ type: "text", text: "✓ verified kei/ui/1234" }],
          structuredContent: {
            kind: "accepted",
            contractId: "kei/ui/1234",
            verdict: "passed",
            placed: true,
            checks: ["#1 (verification:sha256:abcdef123456): passed (executed)"],
          },
        },
      },
    },
    "complete",
  );
  assert.ok(verifyCard);
  const parsedVerify = keiyakuToolCardSchema.parse(verifyCard);
  assert.equal(parsedVerify.archetype, "gate");
  assert.equal(parsedVerify.target, "kei/ui/1234");
  assert.equal(parsedVerify.copyId, "kei/ui/1234");
  assert.ok(parsedVerify.badges.some((b) => b.label === "landed" && b.tone === "success"));
  assert.equal(parsedVerify.rows.length, 1);
  assert.equal(parsedVerify.body, "✓ verified kei/ui/1234");
  assert.equal(parsedVerify.rows[0]?.state, "passed");
  assert.equal(parsedVerify.summary, "1/1 passed");

  // Codex observe call with JSON text output
  const waitCard = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "call-3",
      name: "keiyaku.wait",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { selectors: ["aku/coder/aaaa", "kei/ui/1234"], completion: "any", duration: "30s" },
        output: JSON.stringify({
          kind: "waited",
          members: [
            { kind: "akuma", id: "aku/coder/aaaa", state: "done", answer: "Ready for review" },
            { kind: "contract", id: "kei/ui/1234", state: "waiting", phase: "bound" },
          ],
        }),
      },
    },
    "complete",
  );
  assert.ok(waitCard);
  const parsedWait = keiyakuToolCardSchema.parse(waitCard);
  assert.equal(parsedWait.archetype, "observe");
  assert.equal(parsedWait.rows.length, 2);
  assert.equal(parsedWait.summary, "1 done · 1 waiting");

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

  const amendCard = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "call-4b",
      name: "keiyaku_amend",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { selector: "kei/sample-d386", edits: [{ old: "old line", new: "new line" }], target: "refs/heads/main" },
        output: "✓ amended  kei/sample-d386 · changed objective",
      },
    },
    "complete",
  );
  assert.ok(amendCard);
  assert.equal(amendCard.target, "kei/sample-d386");
  assert.equal(amendCard.subtitle, "1 edit · → main");
  assert.equal(amendCard.prompt, "- old line\n+ new line");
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
  assert.equal(fromDetails.rows.length, 1);
  assert.equal(fromDetails.rows[0]!.id, "aku/review/50a5c25b");

  // Multi-line read-only plain-text verbs (kanshi, show, history, ls, region) stay clean 1-line rows without text scraping
  const kanshiText = "CONTRACTS  3\n  ●  Alpha\n     [ ] deliver  [ ] review\n     kei/alpha-1111";
  const kanshi = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "p-1",
      name: "keiyaku_kanshi",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: { content: [{ type: "text", text: kanshiText }], details: { disposition: "accepted" }, isError: false },
      },
    },
    "complete",
  );
  assert.ok(kanshi);
  assert.deepEqual(kanshi.badges, []);
  assert.deepEqual(kanshi.rows, []);
  assert.equal(kanshi.body, kanshiText);
  assert.equal(kanshi.summary, null);

  const showCard = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "p-1b",
      name: "keiyaku_tools.show",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: { selector: "kei/wave1-a8c0" }, output: "file:///tmp/output.txt" },
    },
    "complete",
  );
  assert.equal(showCard?.target, "kei/wave1-a8c0");
  assert.equal(showCard?.summary, null);
  assert.equal(showCard?.body, "file:///tmp/output.txt");

  const contractHistoryCard = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "p-1c",
      name: "keiyaku_tools.history",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { selector: "kei/clean-j-2d26" },
        output: "history  kei/clean-j-2d26\n\n2026-12-30\n  10:00  #1  bound to main @ abc1234",
      },
    },
    "complete",
  );
  assert.equal(contractHistoryCard?.summary, null);

  const exactHistoryCard = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "p-1d",
      name: "keiyaku_tools.history",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { selector: "kei/clean-j-2d26", item: "3" },
        output: "history  kei/clean-j-2d26\n\n2026-12-30 10:05:00  #3  amend",
      },
    },
    "complete",
  );
  assert.equal(exactHistoryCard?.title, "history #3");
  assert.equal(exactHistoryCard?.summary, null);

  const plainTell = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "p-1e",
      name: "keiyaku_tools.tell",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { selector: "@clean-k", prompt: "Re-run verify now." },
        output: "✓ told aku/elite/0449fc1d (@clean-k)",
      },
    },
    "complete",
  );
  assert.ok(plainTell?.badges.some((b) => b.label === "told" && b.tone === "success"));
  assert.equal(plainTell?.summary, "Re-run verify now.");

  const plainAmend = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "p-1f",
      name: "keiyaku_tools.amend",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { selector: "kei/clean-k-purge-zero-caller-dead-cb51", edits: [{ old: "a", new: "b" }] },
        output: "✓ amended kei/clean-k-purge-zero-caller-dead-cb51 · changed verification",
      },
    },
    "complete",
  );
  assert.equal(plainAmend?.summary, "✓ amended · changed verification");

  const deliverText = "✓ delivered  kei/sample-d386 (8df4a75 -> 85f7dea)\n  note\n  Ship fixes";
  const deliver = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "p-2",
      name: "keiyaku_deliver",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { selector: "kei/sample-d386", message: "Ship fixes" },
        output: { content: [{ type: "text", text: deliverText }], details: { disposition: "accepted" }, isError: false },
      },
    },
    "complete",
  );
  assert.ok(deliver);
  assert.equal(deliver.target, "kei/sample-d386");
  assert.equal(deliver.prompt, "Ship fixes");
  assert.equal(deliver.body, deliverText);
  assert.deepEqual(deliver.badges, []);

  // Error wrapped in { content, details: { disposition: "usage" } } extracts diagnostic line + danger badge
  const arcFailed = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "e-1",
      name: "keiyaku_arc",
      status: "failed",
      error: {
        content: [
          {
            type: "text",
            text: "× arc usage\n  reason  an explicit full contract selector is required",
          },
        ],
        details: { disposition: "usage" },
        isError: true,
      },
      detail: { type: "unknown", input: { body: "# Phase 2" }, output: null },
    },
    "complete",
  );
  assert.ok(arcFailed);
  assert.equal(arcFailed.status, "failed");
  assert.equal(arcFailed.error, "an explicit full contract selector is required");
  assert.ok(arcFailed.badges.some((b) => b.label === "usage" && b.tone === "danger"));
});

test("plain wait recognizes clocked and address-only timeline rows as activity, not the last answer", () => {
  for (const line of [
    "13:04  #10  $ npm test", "#11  ? read a.ts", "13:05  report/12  progress", "turn/8  ✓ done",
    "13:05  ◆ report/12", "       │ progress", "       ⋮ 3 omitted", "13:05  ● #15  working",
    "       · #16  read a.ts", "       ! #17  $ check — exit 1", "       ✓ turn/8  done",
  ]) {
    const card = buildKeiyakuToolCard({
      type: "tool_call", callId: "wait", name: "keiyaku_wait", status: "completed", error: null,
      detail: { type: "unknown", output: [
        "⧗ aku/worker/1234abcd  running turn/8", "  last done turn/1", `  ${line}`,
      ].join("\n") },
    }, "complete");
    assert.equal(card?.rows[0]?.markdown, null);
    assert.deepEqual(card.rows[0]?.activity, [line.trim()]);
  }
});

test("plain wait separates subordinate tool activity from the previous turn", () => {
  const card = buildKeiyakuToolCard({
    type: "tool_call", callId: "wait", name: "keiyaku_wait", status: "completed", error: null,
    detail: { type: "unknown", output: [
      "⧗ aku/worker/1234abcd  running turn/8",
      "  last done turn/1",
      "    codemode 9",
      "    text(42)",
      "  ? run (bash) 10",
      "    $ npm test",
      "  ! run (bash) 11",
      "    detail  exit 1",
    ].join("\n") },
  }, "complete");
  assert.equal(card?.rows.length, 1);
  assert.equal(card.rows[0]?.detail, "last done turn/1");
  assert.equal(card.rows[0]?.markdown, null);
  assert.deepEqual(card.rows[0]?.activity, ["codemode 9", "text(42)", "? run (bash) 10 · $ npm test", "! run (bash) 11 · exit 1"]);
});

test("a review summary preserves the reported verdict as well as placement", () => {
  const card = buildKeiyakuToolCard({
    type: "tool_call", callId: "review", name: "keiyaku_review", status: "completed", error: null,
    detail: { type: "unknown", input: { selector: "kei/demo" },
      output: "✓ reviewed  kei/demo · satisfied\n  not placed · verification missing" },
  }, "complete");
  assert.match(card?.summary ?? "", /satisfied.*not placed · verification missing/u);
});

test("cards retain warnings beside placement and label omitted evidence", () => {
  const output = ["✓ delivered  kei/demo", "  placed -> main (aaaaaaa..bbbbbbb)", "  warning",
    "  target-checkout-retained: /repo", "path\n".repeat(3000)].join("\n");
  const card = buildKeiyakuToolCard({
    type: "tool_call", callId: "p-3", name: "keiyaku_deliver", status: "completed", error: null,
    detail: { type: "unknown", input: { selector: "kei/demo", message: "a".repeat(4100) }, output },
  }, "complete");
  assert.equal(card?.status, "completed");
  assert.match(card?.summary ?? "", /placed -> main.*target-checkout-retained/u);
  assert.ok(card?.badges.some(b => b.tone === "warning"));
  assert.match(card?.prompt ?? "", /truncated/u);
  assert.match(card?.body ?? "", /truncated/u);
});

test("Paseo compiler bundles both client and server entries of keiyaku-paseo cleanly", async (t) => {
  const compiler = await loadPaseoCompiler();
  if (compiler === undefined) {
    t.skip("@getpaseo/server plugin compiler is not installed in this environment");
    return;
  }
  const { clientBundle, serverBundle } = await compiler.compilePlugin({
    client: join(PLUGIN_DIRECTORY, "index.client.tsx"),
    server: join(PLUGIN_DIRECTORY, "index.server.ts"),
  });
  assert.equal(typeof clientBundle, "string");
  assert.equal(typeof serverBundle, "string");
  assert.ok(clientBundle!.includes("keiyaku-tool"));
  assert.ok(serverBundle!.length > 0);

  const evaluateGlobal = (globalThis as unknown as { eval(code: string): unknown }).eval;
  const factory = evaluateGlobal(clientBundle!) as (require: (name: string) => unknown) => {
    default: (client: unknown) => () => void;
  };
  const zod = await import("zod");
  const mod = factory((name) => {
    if (name === "zod") return zod;
    if (name === "@getpaseo/plugin") return { defineRpc: (def: unknown) => def };
    if (name === "@getpaseo/plugin/client") {
      return {
        useAgent: () => null,
        useRpc: () => async () => ({ present: false, contracts: 0, runningAkumas: 0, debts: 0 }),
        useWorkspace: () => null,
        useWorkspaceLayout: () => ({ open() {} }),
      };
    }
    if (name === "react") {
      return {
        useCallback: (fn: unknown) => fn,
        useEffect: () => {},
        useMemo: (fn: () => unknown) => fn(),
        useRef: (initial: unknown) => ({ current: initial }),
        useState: (initial: unknown) => [initial, () => {}],
      };
    }
    if (name === "react/jsx-runtime") {
      const expand = new Set([
        "KanshiBoardView",
        "SectionHeader",
        "ContractRowView",
        "AkumaRowView",
        "DebtRowView",
        "DrawerRow",
        "GatePill",
        "NeedsPill",
        "PriorityBadge",
        "CopyableId",
        "StatusMark",
      ]);
      const jsx = (type: unknown, props: { children?: unknown; header?: unknown; text?: unknown; expanded?: boolean }) =>
        typeof type === "function" && expand.has(type.name)
          ? (type as (value: unknown) => unknown)(props)
          : props.expanded === true && props.header !== undefined
            ? [props.header, props.children]
            : (props.header ?? props.children ?? props.text);
      return { jsx, jsxs: jsx, Fragment: Symbol("Fragment") };
    }
    if (name === "react-native") return { View: "View", Text: "Text", Pressable: "Pressable", ScrollView: "ScrollView" };
    if (name === "@getpaseo/plugin/client/ui") {
      return {
        ComposerPill: "ComposerPill",
        Icon: "Icon",
        Markdown: "Markdown",
        ScrollView: "ScrollView",
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    throw new Error(`Unexpected client runtime require: ${name}`);
  });
  const transformers: unknown[] = [];
  const renderers: unknown[] = [];
  const pills: unknown[] = [];
  const panels: unknown[] = [];
  const commands: unknown[] = [];
  let removed = 0;
  const cleanup = mod.default({
    addTimelineTransformer(contribution: unknown) {
      transformers.push(contribution);
      return () => { removed += 1; };
    },
    addTimelineRenderer(contribution: unknown) {
      renderers.push(contribution);
      return () => { removed += 1; };
    },
    addComposerPillItem(contribution: unknown) {
      pills.push(contribution);
      return () => { removed += 1; };
    },
    addWorkspacePanel(contribution: unknown) {
      panels.push(contribution);
      return () => { removed += 1; };
    },
    addCommandCenterItem(contribution: unknown) {
      commands.push(contribution);
      return () => { removed += 1; };
    },
  });
  assert.equal(transformers.length, 1);
  assert.equal(renderers.length, 1);
  assert.equal(pills.length, 1);
  assert.equal(panels.length, 1);
  assert.equal(commands.length, 1);
  const data = buildKeiyakuToolCard({
    type: "tool_call", callId: "card", name: "keiyaku_status", status: "completed", error: null,
    detail: { type: "unknown", input: { selector: "kei/demo" }, output: { structuredContent: {
      kind: "contract", id: "kei/demo", phase: "accepted", detail: "warning: checkout retained: edits",
    } } },
  }, "complete");
  const renderer = renderers[0] as { Component(props: unknown): unknown };
  const header = renderer.Component({ item: { data }, theme: { colors: { background: "#fff" } },
    layout: { platform: "web", compact: true } });
  assert.match(JSON.stringify(header), /accepted.*checkout retained: edits/u);
  const kanshiCard = buildKeiyakuToolCard({
    type: "tool_call", callId: "board", name: "keiyaku_kanshi", status: "completed", error: null,
    detail: { type: "unknown", input: {}, output: "CONTRACTS  1\n  ●  Demo\n     kei/demo" },
  }, "complete");
  const expandedKanshi = JSON.stringify(renderer.Component({
    item: { data: kanshiCard }, theme: { colors: { background: "#fff" } },
    layout: { platform: "web", compact: false }, defaultExpanded: true,
  }));
  assert.match(expandedKanshi, /CONTRACTS  1.*kei\/demo/u);
  const plainTellData = buildKeiyakuToolCard({
    type: "tool_call", callId: "tell-plain", name: "keiyaku_tools.tell", status: "completed", error: null,
    detail: {
      type: "unknown",
      input: { selector: "aku/legend/ef12df95", prompt: "`live-a100` is online.\n\n1. **Run burst**" },
      output: "✓ told aku/legend/ef12df95",
    },
  }, "complete");
  assert.ok(plainTellData?.badges.some((b) => b.label === "told" && b.tone === "success"));
  assert.equal(plainTellData?.summary, "`live-a100` is online. 1. **Run burst**");
  const expandedTell = JSON.stringify(renderer.Component({
    item: { data: plainTellData }, theme: { colors: { background: "#fff" } },
    layout: { platform: "web", compact: true }, defaultExpanded: true,
  }));
  assert.match(expandedTell, /Prompt.*live-a100.*✓ told aku\/legend\/ef12df95/u);
  assert.doesNotMatch(expandedTell, /"Receipt"/u);

  const plainWaitData = buildKeiyakuToolCard({
    type: "tool_call", callId: "wait-plain", name: "keiyaku_tools.wait", status: "completed", error: null,
    detail: {
      type: "unknown",
      input: { completion: "any", duration: "2m", selectors: ["@legend-review-h", "@clean-n2"] },
      output: [
        "⧗ 1 done · 1 running after 110s",
        "✓ aku/legend/801122da (@legend-review-h)  done turn/4519",
        "  **CLEAN-N1 — SATISFIED.** Merged to `main`.",
        "⧗ aku/elite/3af4bd5b (@clean-n2)  running turn/3",
        "? run (bash) 366",
        "  $ keiyaku verify kei/clean-n2",
      ].join("\n"),
    },
  }, "complete");
  assert.equal(plainWaitData?.rows.length, 2);
  assert.equal(plainWaitData?.rows[0]?.label, "@legend-review-h");
  assert.equal(plainWaitData?.rows[0]?.id, "aku/legend/801122da");
  assert.match(plainWaitData?.rows[0]?.markdown ?? "", /\*\*CLEAN-N1 — SATISFIED\.\*\*/u);
  assert.equal(plainWaitData?.rows[1]?.label, "@clean-n2");
  assert.deepEqual(plainWaitData?.rows[1]?.activity, ["? run (bash) 366 · $ keiyaku verify kei/clean-n2"]);
  assert.equal(plainWaitData?.body, null);
  const expandedWait = JSON.stringify(renderer.Component({
    item: { data: plainWaitData }, theme: { colors: { background: "#fff" } },
    layout: { platform: "web", compact: false }, defaultExpanded: true,
  }));
  assert.match(expandedWait, /@legend-review-h.*CLEAN-N1.*@clean-n2.*keiyaku verify kei\/clean-n2/u);
  assert.doesNotMatch(expandedWait, /"Receipt"/u);

  const structuredWaitV4 = buildKeiyakuToolCard({
    type: "tool_call", callId: "wait-v4", name: "keiyaku_wait", status: "completed", error: null,
    detail: {
      type: "unknown",
      input: { selectors: ["@worker"] },
      output: {
        structuredContent: {
          kind: "wait",
          members: [
            { akuma: "aku/worker/1234abcd", alias: "@worker", state: "done", turn: "turn/4", report: { report: "report/1", text: "Finished **all** checks." } },
          ],
        },
      },
    },
  }, "complete");
  assert.equal(structuredWaitV4?.copyId, "aku/worker/1234abcd");
  assert.equal(structuredWaitV4?.rows[0]?.label, "@worker");
  assert.equal(structuredWaitV4?.rows[0]?.state, "done · turn/4");
  assert.equal(structuredWaitV4?.rows[0]?.markdown, "Finished **all** checks.");
  assert.equal(structuredWaitV4?.body, null);

  const tellWaitPlain = buildKeiyakuToolCard({
    type: "tool_call", callId: "tell-wait-plain", name: "keiyaku_tools.tell", status: "completed", error: null,
    detail: {
      type: "unknown",
      input: { selector: "@scout", prompt: "Summarize", wait: "2m" },
      output: "✓ told aku/worker/abcd1234 (@scout) · turn/4\n  done\n  **All green.**\n  - checked 2 files",
    },
  }, "complete");
  assert.equal(tellWaitPlain?.bodyKind, "answer");
  assert.equal(tellWaitPlain?.body, "**All green.**\n- checked 2 files");
  const expandedTellWait = JSON.stringify(renderer.Component({
    item: { data: tellWaitPlain }, theme: { colors: { background: "#fff" } },
    layout: { platform: "web", compact: false }, defaultExpanded: true,
  }));
  assert.match(expandedTellWait, /"Answer".*\*\*All green\.\*\*/u);
  assert.doesNotMatch(expandedTellWait, /"Receipt"/u);

  const bindShort = buildKeiyakuToolCard({
    type: "tool_call", callId: "bind-short", name: "keiyaku_bind", status: "completed", error: null,
    detail: {
      type: "unknown",
      input: { terms: "# Fix bug\n\nDetails" },
      output: "✓ bound kei/fix/1234 -> main",
    },
  }, "complete");
  const expandedBind = JSON.stringify(renderer.Component({
    item: { data: bindShort }, theme: { colors: { background: "#fff" } },
    layout: { platform: "web", compact: false }, defaultExpanded: true,
  }));
  assert.match(expandedBind, /✓ bound kei\/fix\/1234 -> main/u);
  assert.doesNotMatch(expandedBind, /"Receipt"/u);

  cleanup();
  assert.equal(removed, 5);
});
