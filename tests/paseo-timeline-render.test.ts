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
  assert.equal(regionShared?.subtitle, "--shared");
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

  // Plain-text-only verbs (kanshi, whoami, deliver, show) keep plain text body with no synthetic badges
  const kanshiText = "AKUMA  1\n  !  @deliverer · stranded · 11h ago\n     aku/elite/56476b82 · kei/sample-a7e4";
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
  assert.match(kanshi.summary ?? "", /stranded/u);

  const healthyBoard = [
    "CONTRACTS  3",
    "",
    "  ⧗  First",
    "     [x] deliver (3m ago)  [ ] review    +12 -3  1m ago",
    "     kei/first",
    "",
    "  ✗  Second",
    "     [x] deliver  [!] review (rejected)    +0 -10  5m ago",
    "     kei/second",
    "",
    "  ●  Third",
    "     [ ] deliver  [ ] review    +5 -0  10s ago",
    "     kei/third · @worker",
    "",
    "AKUMA  1",
    "",
    "  ●  @worker  turn/1 · 2m · active 5s ago",
    "     $ npm test",
    "     aku/worker/1234abcd · kei/third",
    "",
    "DEBTS  14",
    "  ○  P1  Fix parser",
    "     debt/fix-parser",
    "… 13 more",
  ].join("\n");
  const healthyKanshi = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "p-1b",
      name: "keiyaku_kanshi",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: { content: [{ type: "text", text: healthyBoard }], details: { disposition: "accepted" }, isError: false },
      },
    },
    "complete",
  );
  assert.ok(healthyKanshi);
  assert.deepEqual(healthyKanshi.badges, []);
  assert.deepEqual(healthyKanshi.rows, []);
  assert.equal(healthyKanshi.summary, "CONTRACTS 3 (2 delivered) · 1 running · 14 debts");

  const hungOnly = buildKeiyakuToolCard(
    {
      type: "tool_call",
      callId: "p-1c",
      name: "keiyaku_kanshi",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: {
          content: [{ type: "text", text: "AKUMA  1\n  ?  @fable · hung · 7d ago · answered turn/3\n     aku/writer/e4132518" }],
          details: { disposition: "accepted" },
          isError: false,
        },
      },
    },
    "complete",
  );
  assert.match(hungOnly?.summary ?? "", /@fable · hung/u);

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
            text: "usage\n× arc usage\n  category  invalid-input\n  diagnostic\n  an explicit full contract selector is required",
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
        "GatePill",
        "NeedsPill",
        "PriorityBadge",
        "CopyableId",
        "StatusMark",
      ]);
      const jsx = (type: unknown, props: { children?: unknown; header?: unknown; expanded?: boolean }) =>
        typeof type === "function" && expand.has(type.name)
          ? (type as (value: unknown) => unknown)(props)
          : props.expanded === true && props.header !== undefined
            ? [props.header, props.children]
            : (props.header ?? props.children);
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
  const boardData = buildKeiyakuToolCard({
    type: "tool_call", callId: "board", name: "keiyaku_kanshi", status: "completed", error: null,
    detail: {
      type: "unknown",
      input: {},
      output: "CONTRACTS  2\n\n  ⧗  Demo\n     [x] deliver (2m ago)  [ ] review    +12 -3  1m ago\n     kei/demo · needs clean-h1-retire-remaining-m1-8032\n  ●  ZeroDiff\n     [ ] deliver    +0 -0  8m ago\n     kei/zero-diff-retire-extra-words-3f2c · @clean-h1\n\nDEBTS  12\n  ○  P1  Fix\n     debt/fix\n… 11 more",
    },
  }, "complete");
  const expandedBoard = renderer.Component({ item: { data: boardData }, theme: { colors: { background: "#fff" } },
    layout: { platform: "web", compact: false }, defaultExpanded: true });
  const renderedJson = JSON.stringify(expandedBoard);
  assert.match(renderedJson, /Demo.*✓.*deliver.*2m.*○.*review.*needs clean-h1…8032.*kei\/demo.*"\+",12.*"-",3.*1m ago.*ZeroDiff.*@clean-h1.*8m ago.*"P",1.*Fix.*… 11 more/u);
  assert.doesNotMatch(renderedJson, /"\+",0/u);
  const compactBoard = renderer.Component({ item: { data: boardData }, theme: { colors: { background: "#fff" } },
    layout: { platform: "web", compact: true }, defaultExpanded: true });
  assert.match(JSON.stringify(compactBoard), /@clean-h1.*kei\/…3f2c/u);
  const plainTellData = buildKeiyakuToolCard({
    type: "tool_call", callId: "tell-plain", name: "keiyaku_tools.tell", status: "completed", error: null,
    detail: {
      type: "unknown",
      input: { selector: "aku/legend/ef12df95", prompt: "`live-a100` is online.\n\n1. **Run burst**" },
      output: "▸ aku/legend/ef12df95  told\n  input 1f3abe0e-f087-4101-9609-3f195aa42776",
    },
  }, "complete");
  assert.ok(plainTellData?.badges.some((b) => b.label === "told" && b.tone === "success"));
  assert.equal(plainTellData?.summary, "`live-a100` is online. 1. **Run burst**");
  const expandedTell = JSON.stringify(renderer.Component({
    item: { data: plainTellData }, theme: { colors: { background: "#fff" } },
    layout: { platform: "web", compact: true }, defaultExpanded: true,
  }));
  assert.match(expandedTell, /Prompt.*live-a100/u);
  assert.doesNotMatch(expandedTell, /Receipt|1f3abe0e/u);
  cleanup();
  assert.equal(removed, 5);
});
