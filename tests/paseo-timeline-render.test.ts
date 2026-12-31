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

test("plain wait keeps completed Markdown and running activity in separate member rows", () => {
  const card = completedCard("keiyaku_tools.wait", {
    completion: "any", duration: "2m", selectors: ["@reviewer", "@worker"],
  }, [
    "⧗ 1 done · 1 running after 110s",
    "✓ aku/reviewer/801122da (@reviewer)  done turn/4519",
    "  **Satisfied.** Merged to `main`.",
    "⧗ aku/worker/3af4bd5b (@worker)  running turn/3",
    "? run (bash) 366",
    "  $ keiyaku verify kei/demo",
  ].join("\n"));
  assert.ok(card);
  assert.equal(card.rows.length, 2);
  const [done, running] = card.rows;
  assert.equal(done?.label, "@reviewer");
  assert.equal(done?.id, "aku/reviewer/801122da");
  assert.equal(done?.markdown, "**Satisfied.** Merged to `main`.");
  assert.equal(running?.label, "@worker");
  assert.deepEqual(running?.activity, ["? run (bash) 366 · $ keiyaku verify kei/demo"]);
  assert.equal(card.body, null);
});

test("structured v4 wait uses the member's copyable identity, turn and report", () => {
  const card = completedCard("keiyaku_wait", { selectors: ["@worker"] }, { structuredContent: {
    kind: "wait",
    members: [{ akuma: "aku/worker/1234abcd", alias: "@worker", state: "done", turn: "turn/4",
      report: { report: "report/1", text: "Finished **all** checks." } }],
  } });
  assert.ok(card);
  assert.equal(card.copyId, "aku/worker/1234abcd");
  assert.equal(card.rows[0]?.label, "@worker");
  assert.equal(card.rows[0]?.state, "done · turn/4");
  assert.equal(card.rows[0]?.markdown, "Finished **all** checks.");
  assert.equal(card.body, null);
});

test("plain tell separates the admission receipt from the full prompt and its compact summary", () => {
  const prompt = "`live-a100` is online.\n\n1. **Run burst**";
  const receipt = "✓ told aku/legend/ef12df95 (@scout)";
  const card = completedCard("keiyaku_tools.tell", { selector: "@scout", prompt }, receipt);
  assert.ok(card);
  assert.equal(card.copyId, "aku/legend/ef12df95");
  assert.ok(card.badges.some(b => b.label === "told" && b.tone === "success"));
  assert.equal(card.summary, "`live-a100` is online. 1. **Run burst**");
  assert.equal(card.prompt, prompt);
  assert.equal(card.body, receipt);
});

const observedTell = completedTool("keiyaku_tools.tell", { selector: "@scout", prompt: "Summarize", wait: "2m" },
  "✓ told aku/worker/abcd1234 (@scout) · turn/4\n  done\n  **All green.**\n  - checked 2 files");

test("plain tell with wait extracts the answer without receipt or output indentation", () => {
  const card = buildKeiyakuToolCard(observedTell, "complete");
  assert.equal(card?.bodyKind, "answer");
  assert.equal(card.body, "**All green.**\n- checked 2 files");
});

test("plain bind retains its short receipt separately from the authored terms", () => {
  const terms = "# Fix bug\n\nDetails";
  const receipt = "✓ bound kei/fix/1234 -> main";
  const card = completedCard("keiyaku_bind", { terms }, receipt);
  assert.equal(card?.prompt, terms);
  assert.equal(card.body, receipt);
  assert.equal(card.bodyKind, "receipt");
});

test("structured Contract status preserves an accepted state alongside its warning", () => {
  const card = completedCard("keiyaku_status", { selector: "kei/demo" }, { structuredContent: {
    kind: "contract", id: "kei/demo", phase: "accepted", detail: "warning: checkout retained: edits",
  } });
  assert.ok(card?.badges.some(b => b.label === "accepted"));
  assert.match(card?.summary ?? "", /checkout retained: edits/u);
});

test("Paseo bundles both entries and registers a renderable timeline contribution", async (t) => {
  const compiler = await loadPaseoCompiler();
  if (compiler === undefined) return t.skip("@getpaseo/server plugin compiler is not installed in this environment");
  const { clientBundle, serverBundle } = await compiler.compilePlugin({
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
