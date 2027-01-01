import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { appendActivity, beginTurn, endTurn } from "../src/akuma/heart/index.js";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { parseAkumaId } from "../src/akuma/identity.js";
import { projectFact } from "../src/akuma/projection.js";
import { AgentEventChannel, type ToolInput } from "../src/akuma/provider.js";
import { createAcpEventState } from "../src/akuma/providers/acp/events.js";
import { emitAntigravityUpdate } from "../src/akuma/providers/antigravity/events.js";
import { emitClaudeMessage } from "../src/akuma/providers/claude/events.js";
import { translatePiEvent } from "../src/akuma/providers/pi/events.js";
import { ToolObservations } from "../src/akuma/providers/tool-observations.js";
import { summarizeFrontier } from "../src/akuma/status-projection.js";
import { compactTimelineItem } from "../src/akuma/timeline-text.js";
import { historyText } from "../src/cli/render/akuma-activity.js";
import { renderContractHistory } from "../src/cli/render/contract-history.js";
import { renderDebtShow, renderDebtUpdate, renderDoctor } from "../src/cli/render/debt.js";
import { renderKanshiText } from "../src/cli/render/kanshi.js";
import { placementLines } from "../src/cli/render/receipt.js";
import { namedValueLines } from "../src/cli/render/settings.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { changeId, contractId, gate, requirementId, snapshotId } from "../src/core/facts/types.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { Keiyaku } from "../src/index.js";
import type { ContractHistoryEvent } from "../src/library/contract-types.js";
import type { Settings } from "../src/settings.js";
import { cliJson, contractDetail, runCli } from "./support/cli-fixtures.js";
import { bornBody } from "./support/akuma-fixtures.js";
import { makeGitRepository } from "./support/git.js";
import { completedTool, startedTool, turnStarted, AKUMA_ACTIVITY_AT } from "./support/kanshi-activity.js";
import { temporaryDirectory } from "./support/process.js";

const context = { columns: 120, color: false };
const contract = contractId("kei/delivery");
const akuma = parseAkumaId("aku/worker/abcd1234").id;
const delivery = { contractId: contract, candidate: snapshotId("a".repeat(40)), integration: snapshotId("b".repeat(40)), contentId: changeId("0".repeat(40)) };

test("Akuma status leads with the selected alias and current work, above copyable coordinates", () => {
  const value = {
    kind: "akuma",
    id: akuma,
    life: "running",
    cwd: "/work/repo",
    provider: "fixture",
    contract,
    turn: "turn/3",
    turnTiming: { startedAt: AKUMA_ACTIVITY_AT, lastActivityAt: "2026-01-01T10:00:06.000Z" },
    surveillants: ["watcher"],
  } as const;
  const result = { kind: "returned", value } as const;
  const now = Date.parse(AKUMA_ACTIVITY_AT) + 8_000;
  const text = renderVerb("status", { selector: "@solver" }, result, { ...context, now, owner: "watcher" });
  assert.match(text, /^\u25cf @solver {2}running turn\/3 \u00b7 8s elapsed \u00b7 active 2s ago \u00b7 watching$/mu);
  assert.ok(text.includes(`  ${akuma} \u00b7 ${contract}\n  /work/repo`));
  const other = renderVerb("status", { selector: akuma }, result, { ...context, now, owner: "other" });
  assert.ok(other.startsWith(`\u25cf ${akuma}  running turn/3`));
  assert.ok(!other.includes("watching"));
});

test("Contract history renders action attribution compactly and retains exact provenance", () => {
  const event = { kind: "abandoned", id: "1", at: "2026-09-28T15:18:00Z", note: "Done" } as const;
  const external = { kind: "external", integration: "pi", id: "12345678-aaaa-bbbb-cccc-123456789abc" } as const;
  const attribution = { caller: external, provider: "pi", model: "model", effort: "high" };
  const unavailable = { kind: "unavailable", category: "internal", diagnostic: "cannot read" } as const;
  const page = renderContractHistory({ kind: "contract", contractId: contract, attribution: unavailable, events: [
    { ...event, attribution },
    { ...event, id: "2", attribution: { caller: { kind: "external", integration: "api", id: "abcdef0123456789" } } },
    { ...event, id: "3", attribution: { caller: { kind: "akuma", akumaId: akuma, world: "/world" as never } } },
    { ...event, id: "4" },
    { ...event, id: "5", attribution: { caller: { kind: "external", integration: "api", id: "abcdefghijklmnopqrst" } } },
    { ...event, id: "6", attribution: { model: "fallback-model" } },
  ] });
  assert.match(page, /abandoned · by pi:12345678\n\s+Done/u);
  assert.match(page, /abandoned · by api:abcdef01\n\s+Done/u);
  assert.match(page, /abandoned · by aku\/worker\/abcd1234\n\s+Done/u);
  assert.match(page, / 4\s+abandoned\n\s+Done/u);
  assert.match(page, /abandoned · by api:abcdefghijklmno…\n\s+Done/u);
  assert.match(page, /abandoned · by fallback-model\n\s+Done/u);
  assert.doesNotMatch(page, /runtime| · high/u);
  assert.match(page, /! Attribution unavailable · internal · cannot read/u);
  const longPreview = renderContractHistory({ kind: "contract", contractId: contract, events: [{ ...event, note: "x".repeat(100) }] });
  const [headline, preview] = longPreview.split("\n").slice(-2);
  assert.equal(preview?.indexOf("x"), headline?.indexOf("abandoned"));
  assert.equal(preview?.trim().length, 88);
  assert.ok(preview?.endsWith("…"));
  const exact = renderContractHistory({ kind: "contract-exact", contractId: contract, event: { ...event, attribution }, attribution: unavailable });
  assert.match(exact, / 1  abandoned\n  by  pi:12345678-aaaa-bbbb-cccc-123456789abc\n  runtime  pi · model · high/u);
  assert.match(exact, /  runtime  pi · model · high/u);
  assert.match(exact, /! Attribution unavailable · internal · cannot read/u);
  const exactAkuma = renderContractHistory({ kind: "contract-exact", contractId: contract, event: {
    ...event, attribution: { caller: { kind: "akuma", akumaId: akuma, world: "/world" as never } },
  } });
  assert.match(exactAkuma, /  by  aku\/worker\/abcd1234 · world \/world/u);
  const sameWorld = renderContractHistory({ kind: "contract-exact", contractId: contract, world: "/world" as never, event: {
    ...event, attribution: { caller: { kind: "akuma", akumaId: akuma, world: "/world" as never } },
  } });
  assert.match(sameWorld, /  by  aku\/worker\/abcd1234\n  note/u);
  assert.doesNotMatch(sameWorld, /· world/u);
  const claimed = renderContractHistory({
    kind: "contract-exact", contractId: contract, event: { kind: "claimed", id: "12", at: event.at, deliveryId: "10" },
  });
  assert.match(claimed, / 12  claimed\n  delivery  10$/u);
});

test("Contract history summarizes journal events while exact reads retain the historical terms", () => {
  const previous = "# Historical terms\n\n## Intent\nOriginal intent.\n\n## Region\n~~~\nsrc/a.ts\n~~~\n";
  const document = previous.replace("src/a.ts", "src/a.ts\nsrc/b.ts");
  const initial = {
    kind: "bind",
    id: "1",
    at: "2026-09-28T15:18:00Z",
    start: snapshotId("1".repeat(40)),
    target: "refs/heads/main",
    document: previous,
    gates: [gate("verified"), gate("reviewed")],
    requirements: {},
    after: [],
  } as const satisfies ContractHistoryEvent;
  const amend = {
    kind: "amend",
    id: "2",
    at: "2026-09-28T15:19:00Z",
    note: "Include the new source.\nExplain the changed scope.",
    document,
    gates: [gate("reviewed")],
    changes: { sections: ["Region"], insertions: 1, deletions: 0, gatesRemoved: [gate("verified")] },
    requirements: {},
    after: [],
  } as const satisfies ContractHistoryEvent;
  const sha = "a".repeat(64);
  const dispatches = [
    { at: "2026-09-28T15:20:01Z", akumaId: akuma, aliases: ["@alpha"] },
    { at: "2026-09-28T15:20:40Z", akumaId: parseAkumaId("aku/worker/2222bbbb").id, aliases: ["@beta"] },
  ].map((event) => ({ kind: "dispatch" as const, ...event }));
  const timeline = renderContractHistory({
    kind: "contract",
    contractId: contract,
    events: [
      initial,
      amend,
      ...dispatches,
      {
        kind: "attestation",
        id: "3",
        at: "2026-09-28T15:21:00Z",
        gate: gate("reviewed"),
        requirement: requirementId("gate:reviewed"),
        verdict: "unsatisfied",
        subject: `[["document","document:sha256:${sha}"]]`,
        summary: "Missing cleanup.\nSecond line omitted.",
      },
      {
        kind: "deliver",
        id: "4",
        at: "2026-09-28T15:22:00Z",
        ...delivery,
        predecessor: snapshotId("c".repeat(40)),
        note: "Fixed parser cleanup.",
        requireBranchesToBeUpToDate: true,
      },
    ],
    dispatches: { kind: "unavailable", category: "authority-corruption", diagnostic: "Dispatch has invalid fields" },
  });
  let previousPosition = -1;
  for (const fact of [
    "bound to main @ 1111111",
    "amended Region (+1 -0) \u00b7 gates -verify",
    "Include the new source.",
    "dispatched @alpha, @beta",
    "\u00d7 review",
    "Missing cleanup.",
    "delivered aaaaaaa",
    "Fixed parser cleanup.",
    "Dispatch history unavailable \u00b7 authority-corruption \u00b7 Dispatch has invalid fields",
  ]) {
    const position = timeline.indexOf(fact);
    assert.ok(position > previousPosition, fact);
    previousPosition = position;
  }
  assert.doesNotMatch(timeline, /Explain the changed scope|Second line omitted|Original intent|a{64}/u);
  const review = renderContractHistory({ kind: "contract-exact", contractId: contract, event: {
    kind: "attestation", id: "3", at: amend.at, gate: gate("reviewed"), requirement: requirementId("gate:reviewed"),
    verdict: "unsatisfied", subject: "subject", summary: "Missing cleanup.",
    attribution: { caller: { kind: "external", integration: "pi", id: "actor" }, model: "model" },
  } });
  assert.match(review, /  gate  reviewed[\s\S]*  verdict  unsatisfied[\s\S]*  by  pi:actor\n  runtime  model\n  summary/u);
  const exact = { kind: "contract-exact", contractId: contract, event: { ...amend, attribution: { caller: { kind: "external", integration: "pi", id: "actor" }, model: "model" } }, previousDocument: previous } as const;
  const diff = renderContractHistory(exact);
  assert.match(diff, /changed  Region \(\+1 -0\) \u00b7 gates -verify[\s\S]*\+src\/b\.ts/u);
  assert.match(diff, /changed  [^\n]+\n  by  pi:actor\n  runtime  model\n  note[\s\S]*  diff/u);
  assert.doesNotMatch(diff, /Original intent/u);
  const longTerms = document + "historical line\n".repeat(150) + "end of historical terms\n";
  const full = renderContractHistory({ ...exact, event: { ...exact.event, document: longTerms } }, { full: true });
  assert.match(full, /  gates  reviewed[\s\S]*  by  pi:actor\n  runtime  model\n  note[\s\S]*  document/u);
  assert.match(full, /note\n  Include the new source\.\n  Explain the changed scope\./u);
  assert.ok(
    full.includes(
      longTerms
        .trimEnd()
        .split("\n")
        .map((line) => (line ? `  ${line}` : ""))
        .join("\n"),
    ),
  );
});

test("Debt show and doctor keep complete body and native prerequisite facts", () => {
  const id = "debt/root";
  const body = "## Plan\n\n- first line\n  second line";
  const shown = renderDebtShow({
    kind: "present",
    id,
    title: "Root",
    state: "open",
    priority: 2,
    body,
    note: "new note",
    createdAt: "2026-08-12T00:00:00.123Z",
    updatedAt: "2026-08-12T00:01:00.456Z",
    needs: [
      { id: "debt/child", state: "drop" },
      { id: "debt/gone", state: "missing" },
    ],
  });
  assert.match(shown, /^\u25cb debt\/root \u00b7 open \u00b7 P2 \u2014 Root$/mu);
  assert.match(shown, /^ +needs debt\/child \u00b7 dropped\n +needs debt\/gone \u00b7 missing$/mu);
  assert.match(shown, /^ +created  2026-08-12T00:00:00Z$/mu);
  assert.ok(shown.endsWith(`  note  new note\n\n${body}`));
  assert.equal(renderDebtUpdate(id, { kind: "accepted", changes: ["note"] }), `\u2713 updated  ${id} \u00b7 note`);
  assert.equal(renderDebtUpdate(id, { kind: "accepted" }), `\u2713 unchanged  ${id}`);
  assert.match(renderDebtShow({ kind: "missing", id }), /show refused[\s\S]*debt missing/u);
  assert.equal(renderDebtShow({ kind: "absent" }), "debt world absent");
  assert.equal(renderDoctor({ kind: "present" }), "\u2713 doctor  healthy");
  assert.match(
    renderDoctor({
      kind: "present",
      issues: [
        { kind: "missing-target", debtId: id, target: "debt/gone" },
        { kind: "cycle", debts: [id, "debt/child"] },
      ],
    }),
    /^! doctor\n! missing-target debt\/root needs debt\/gone\n! cycle needs debt\/root debt\/child$/u,
  );
});

test("shell headlines unwrap launchers and leading setup without shortening exact history", () => {
  const multi = '\r\n  # setup\r\nset -eu\ncd /tmp\nA=one\nexport B="two words"\ncd src && npm test\necho after';
  const grep = `bash -c 'set +x; . env; cd src && grep '"'"'a;b'"'"' index.ts'`;
  const cases = [
    [multi, "$ npm test echo after"],
    [`/bin/zsh -lc 'source "a;b"; cd "foo && bar" && export A=1; check && echo ok'`, "$ check && echo ok"],
    [grep, "$ grep 'a;b' index.ts"],
    [String.raw`/usr/local/bin/bash -lc "source \"a;b\"; cd /tmp && echo \"x && y\""`, '$ echo "x && y"'],
    [`"/bin/zsh" -lc 'set -eu; cd src; npm test'`, "$ npm test"],
    [`'/path with spaces/bin/bash' -lc 'source env; npm test'`, "$ npm test"],
    ["VAR=1 npm test", "$ VAR=1 npm test"],
    ["cd dir || exit; next", "$ cd dir || exit; next"],
  ] as const;
  for (const [command, preview] of cases) {
    const row = startedTool(2, "bash", { kind: "run", command });
    assert.equal(compactTimelineItem(row).text, preview, command);
    assert.equal(summarizeFrontier([turnStarted(), row], 1).activity, `run ${preview}`, command);
  }
  const exactGrep = startedTool(2, "bash", { kind: "run", command: grep });
  assert.equal(historyText({ kind: "akuma-activity", akumaId: akuma, row: exactGrep }, {}), `run $ ${grep}`);
  const row = startedTool(2, "bash", { kind: "run", command: multi });
  assert.equal(
    historyText({ kind: "akuma-activity", akumaId: akuma, row }, {}),
    `run $\n${multi}`,
  );
});

test("Claude, Pi, and Antigravity shell calls share headline previews and exact history", async () => {
  const claude = `/bin/zsh -lc 'rg -n TODO src'`;
  const pi = "sed -n '1,40p' docs/README.md";
  const antigravity = `bash -c 'find src -type f'`;
  const channel = new AgentEventChannel();
  const emit = channel.emit.bind(channel);
  emitClaudeMessage(
    {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "c", name: "Bash", input: { command: claude } }] },
    } as SDKMessage,
    channel,
    new ToolObservations(emit),
  );
  translatePiEvent(
    { type: "tool_execution_start", toolCallId: "p", toolName: "bash", args: { command: pi } },
    { answer: "", assistantSeen: false, tools: new ToolObservations(emit) },
    emit,
  );
  emitAntigravityUpdate(
    {
      sessionUpdate: "tool_call",
      name: "run_command",
      toolCallId: "a",
      title: "display title",
      rawInput: { CommandLine: antigravity },
    },
    createAcpEventState(emit),
    emit,
  );
  channel.end();
  const rows = [];
  for await (const event of channel)
    rows.push(
      projectFact({ kind: "activity", sequence: rows.length + 2, turnSequence: 1, at: AKUMA_ACTIVITY_AT, event }),
    );
  assert.equal(rows.length, 3);
  const expected = [
    [claude, "$ rg -n TODO src"],
    [pi, "$ sed -n '1,40p' docs/README.md"],
    [antigravity, "$ find src -type f"],
  ] as const;
  for (const [i, row] of rows.entries()) {
    assert.equal(row.kind, "tool");
    const [raw, preview] = expected[i]!;
    assert.equal(compactTimelineItem(row).text, preview);
    assert.equal(summarizeFrontier([turnStarted(), row], 1).activity, `run ${preview}`);
    assert.equal(historyText({ kind: "akuma-activity", akumaId: akuma, row }, {}), `run $ ${raw}`);
  }
});

test("a truncated shell headline remains visibly partial", () => {
  const command = "zsh -lc 'cd /tmp && cat incomple";
  const row = { ...startedTool(2, "bash", { kind: "run", command }), truncated: true } as const;
  assert.equal(compactTimelineItem(row).text, "$ cat incomple\u2026");
  assert.equal(historyText({ kind: "akuma-activity", akumaId: akuma, row }, {}), `run $ ${command}`);
});

test("generic tool previews keep primary payloads and compact structured evidence", () => {
  const code = { code: 'const value = "quoted";\ntext(value);', __meantime__: "auto" };
  const cases: [ToolInput, boolean, string][] = [
    [code, false, 'tool const value = "quoted"; text(value);'],
    [code, true, 'tool const value = "quoted"; text(value);\u2026'],
    [{ alpha: 1, beta: "x", gamma: [true, null] }, false, "tool alpha=1 beta=x gamma=[true,null]"],
    ["legacy prefix", true, 'tool "legacy prefix"\u2026'],
  ];
  for (const [input, truncated, expected] of cases) {
    const row = { ...completedTool(2, "tool", { kind: "other", input }), ...(truncated ? { truncated: true as const } : {}) };
    assert.equal(compactTimelineItem(row).text, expected);
  }
});

test("fetch summaries defer the prompt to exact history", () => {
  const row = completedTool(2, "WebFetch", { kind: "fetch", url: "https://example.com", prompt: "Extract links" });
  const expected = "fetch https://example.com";
  assert.equal(compactTimelineItem(row).text, expected);
  assert.equal(summarizeFrontier([turnStarted(), { ...row, phase: "started" }], 1).activity, expected);
  assert.equal(historyText({ kind: "akuma-activity", akumaId: akuma, row }, {}), `${expected}\nExtract links`);
});

test("exact tool history recovers file payloads and complete generic input", () => {
  const exact = (row: ReturnType<typeof completedTool>) =>
    historyText({ kind: "akuma-activity", akumaId: akuma, row }, {});
  const patch = "@@ retained @@\n-old\n+new\n";
  const edit = completedTool(2, "edit", { kind: "fileChange", changes: [
    { op: "update", path: "a.ts", patch, oldText: "ignored" },
    { op: "update", path: "b.ts", oldText: "before\n", newText: "after\n" },
    { op: "add", path: "c.ts", content: "// created\n  indented\n" },
  ] });
  const payload = [`edit 3 files \u00b7 a.ts ... \u2014 ~\na.ts\n${patch}`, "b.ts\n@@ -1,1 +1,1 @@\n-before\n+after",
    "c.ts\n// created\n  indented\n"].join("\n");
  assert.equal(exact(edit), payload);

  const code = `first\n  ${"x".repeat(400)}`;
  const output = "line one\n  line two";
  const result = { status: "ok", message: output, output } as const;
  const generic = completedTool(3, "tool", { kind: "other", input: { code } }, result);
  assert.equal(exact(generic), `tool\n${code}\n\n${output}`);
  const input = { code, __meantime__: "auto", options: [true, null] };
  assert.equal(exact(completedTool(4, "tool", { kind: "other", input })), `tool ${JSON.stringify(input)}`);
});

test("compact budgets count whole graphemes and leave file coordinates intact", () => {
  const unit = "\u{1F469}\u200D\u{1F4BB}";
  const payload = unit.repeat(81);
  const clipped = `${unit.repeat(80)}\u2026`;
  const path = `/work/${"source/".repeat(30)}nested.ts`;
  const cases = [
    [startedTool(2, "bash", { kind: "run", command: payload }), `$ ${clipped}`],
    [startedTool(3, "grep", { kind: "search", query: payload, path }), `search ${clipped} \u00b7 ${path}`],
    [completedTool(4, "read", { kind: "read", path, offset: 7, limit: 4 }), `read ${path} \u00b7 L7-10`],
  ] as const;
  for (const [row, expected] of cases) assert.equal(compactTimelineItem(row).text, expected);
  assert.equal(
    compactTimelineItem({
      kind: "thought",
      sequence: 5,
      turnSequence: 1,
      at: AKUMA_ACTIVITY_AT,
      text: "**Plan**\n\nLook at\n the tests.",
    }).text,
    "**Plan**\n\nLook at\n the tests.",
  );
});

test("paged CLI history distinguishes authored ellipsis from display omission", async (t) => {
  const { path: cwd } = makeGitRepository();
  const home = temporaryDirectory(t, "keiyaku-preview-home-");
  const { allocated, holder, body } = await bornBody(cwd, "aabb1234", AKUMA_ACTIVITY_AT);
  try {
    const turn = await beginTurn(allocated.paths, { bodySequence: body.sequence, startedAt: AKUMA_ACTIVITY_AT });
    const prefix = `${"a".repeat(359)}\u2026`;
    const stored = [prefix, `${prefix}LOST`];
    const ids: number[] = [];
    for (const text of stored)
      ids.push(
        await appendActivity(allocated.paths, {
          turnSequence: turn.sequence,
          at: AKUMA_ACTIVITY_AT,
          event: { type: "assistant", text },
        }),
      );
    const runtime = { cwd, environment: { HOME: home, USERPROFILE: home, KEIYAKU_HOME: home } };
    const history = await runCli(["history", allocated.id], runtime);
    assert.equal(history.exit, 0, history.stderr);
    assert.ok(
      history.stdout.endsWith(
        `\u25cf ${ids[0]}\n       \u2502 ${prefix}\n       \u25cf ${ids[1]}\n       \u2502 ${prefix}\u2026\n`,
      ),
    );
    const exact = await runCli(["history", allocated.id, "--id", String(ids[1])], runtime);
    assert.equal(exact.exit, 0, exact.stderr);
    assert.equal(exact.stdout, `said: ${stored[1]}\n`);
    const native = await Keiyaku.for(runtime).history({ selector: allocated.id, item: String(ids[1]) });
    const json = await runCli(["history", allocated.id, "--id", String(ids[1]), "--json"], runtime);
    assert.equal(json.exit, 0, json.stderr);
    assert.equal(json.stdout, `${JSON.stringify(native)}\n`);

    const command = "set -e\nprintf '%s' 'two  spaces'";
    const output = "first line\n  next line";
    const tool = await appendActivity(allocated.paths, {
      turnSequence: turn.sequence, at: AKUMA_ACTIVITY_AT,
      event: { type: "tool", id: "tool", name: "bash", phase: "completed", call: { kind: "run", command },
        result: { status: "error", exitCode: 2, message: "failed", output } },
    });
    const activity = await runCli(["history", allocated.id, String(tool)], runtime);
    assert.equal(activity.exit, 0, activity.stderr);
    assert.equal(activity.stdout, `error: run $ \u2014 exit 2\n${command}\nfailed\n\n${output}\n`);
    const answer = "  exact\nanswer bytes";
    await endTurn(allocated.paths, { turnSequence: turn.sequence, completedAt: AKUMA_ACTIVITY_AT,
      outcome: { kind: "answered", answer, session: { sessionId: "fixture" } },
    });
    for (const item of ["--answer", `turn/${turn.sequence}`]) {
      const result = await runCli(["history", allocated.id, item], runtime);
      assert.equal(result.exit, 0, result.stderr);
      assert.equal(result.stdout, answer);
    }
  } finally {
    holder.release();
  }
});

test("settings scope coordinates containing controls round-trip to the actual file", { skip: process.platform === "win32" }, async (t) => {
  const root = temporaryDirectory(t, "keiyaku-settings-path-");
  const cwd = join(root, 'project\t\u001b"\\\u200d');
  mkdirSync(join(cwd, ".keiyaku"), { recursive: true });
  execFileSync("git", ["init", "--quiet", cwd]);
  const project = join(cwd, ".keiyaku", "settings.json");
  writeFileSync(project, "{}");
  const runtime = { cwd, environment: { KEIYAKU_HOME: root } };
  const json = await cliJson<Pick<Settings, "scopes">>(["settings"], runtime);
  const text = await runCli(["settings"], runtime);
  assert.equal(json.exit, 0, json.stderr);
  assert.equal(text.exit, 0, text.stderr);
  const encoded = /^  project  read \u00b7 (.+)$/mu.exec(text.stdout)?.[1];
  assert.ok(encoded);
  assert.doesNotMatch(encoded, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  assert.equal(JSON.parse(encoded), realpathSync.native(project));
  assert.equal(json.value.scopes.project.path, realpathSync.native(project));
});

test("standalone Contract and Debt catalogues put titles first and keep native status", () => {
  const text = renderVerb(
    "ls",
    { selector: "kei/" },
    {
      kind: "returned",
      value: {
        kind: "contract-catalogue",
        rows: [
          { id: contract, title: "Awaiting evidence", phase: "bound", delivered: true },
          { id: contractId("kei/new"), phase: "bound" },
          { id: contractId("kei/landed"), title: "Landed", phase: "claimed", delivered: true },
          { id: contractId("kei/stopped"), title: "Stopped", phase: "abandoned", delivered: true },
        ],
        skipped: 1,
        more: true,
      },
    },
    context,
  );
  let prior = -1;
  for (const [mark, title, detail] of [
    ["\u29d7", "Awaiting evidence", `${contract} \u00b7 bound \u00b7 delivered`],
    ["\u25cb", "title unavailable", "kei/new \u00b7 bound \u00b7 undelivered"],
    ["\u2713", "Landed", "kei/landed \u00b7 accepted"],
    ["\u00d7", "Stopped", "kei/stopped \u00b7 abandoned \u00b7 delivered"],
  ] as const) {
    const at = text.indexOf(title);
    assert.ok(at > prior && text.slice(prior + 1, at).includes(mark) && text.indexOf(detail) > at, title);
    prior = at;
  }
  assert.match(text, /! 1 journal skipped\n  \u2026$/u);
  const debts = renderVerb(
    "ls",
    { selector: "debt/" },
    {
      kind: "returned",
      value: {
        kind: "debt-catalogue",
        rows: [
          { id: "debt/ready", title: "Ready for work", priority: 1, disposition: "ready" },
          { id: "debt/blocked", title: "Waiting to start", priority: 2, disposition: "blocked" },
        ],
        more: true,
      },
    },
    context,
  );
  assert.ok(debts.indexOf("P1  Ready for work") < debts.indexOf("P2  Waiting to start"));
  assert.match(debts, /debt\/blocked \u00b7 blocked/u);
  assert.ok(debts.trimEnd().endsWith("\u2026"));
});

test("standalone Akuma catalogue keeps settled metadata and row separators", () => {
  const peer = parseAkumaId("aku/worker/abcd1235").id;
  const text = renderVerb(
    "ls",
    { selector: "aku/" },
    {
      kind: "returned",
      value: {
        kind: "akuma-catalogue",
        observedAt: AKUMA_ACTIVITY_AT,
        rows: [
          { id: akuma, aliases: [parseAkumaAlias("@solver")], life: "asleep", contract, surveillants: ["watcher"] },
          { id: peer, life: "killed" },
        ],
      },
    },
    { ...context, owner: "watcher" },
  );
  assert.deepEqual(text.split("\n"), [
    "AKUMA",
    "",
    "  \u25cb  @solver  asleep",
    `     ${akuma} \u00b7 ${contract} \u00b7 watching`,
    "",
    `  \u00d7  ${peer}  killed`,
  ]);
});

test("spawn distinguishes a malformed definition from absence", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-cli-definition-");
  const home = join(root, "home");
  const definitions = join(home, "akumas");
  mkdirSync(definitions, { recursive: true });
  const broken = join(definitions, "broken.md");
  writeFileSync(broken, "---\nprovider: false\n---\n");
  const runtime = { cwd: root, environment: { KEIYAKU_HOME: home } };
  const missing = await cliJson<{ absent: boolean; searched: string[] }>(["spawn", "missing", "go"], runtime);
  assert.equal(missing.exit, 1);
  assert.equal(missing.value.absent, true);
  assert.ok(missing.value.searched.includes(join(definitions, "missing.md")));
  const invalid = await runCli(["spawn", "broken", "go"], runtime);
  assert.equal(invalid.exit, 1);
  assert.match(invalid.stdout, /reason  is invalid: Akuma provider must be a nonblank string \u00b7 broken/u);
  assert.ok(invalid.stdout.includes(`searched  ${broken}`));
});

test("opaque fields preserve type and structure and escape unsafe keys and strings reversibly", () => {
  const unsafe = "a\u200db";
  assert.deepEqual(
    namedValueLines("value", { camelCase: "false", camel_case: false, empty: [], rows: [1, "1"], [unsafe]: "a\n\tb" }),
    [
      "value",
      '  camelCase  "false"',
      "  camel_case  false",
      "  empty  []",
      '  rows  [1, "1"]',
      '  "a\\u200db"  "a\\n\\tb"',
    ],
  );
  for (const value of [unsafe, "a\ufffdb", "\u2028\u2029", "\u007f", "\n\t"]) {
    const [line] = namedValueLines("value", value);
    assert.ok(line);
    assert.equal(JSON.parse(line.slice("value  ".length)), value);
    assert.doesNotMatch(line, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  }
});

test("addressed status keeps workspace and check evidence even after termination", () => {
  const at = "2026-08-12T00:00:00.000Z";
  const previousSnapshot = snapshotId("abcdef01" + "1".repeat(32));
  const currentSnapshot = snapshotId("abcdef02" + "2".repeat(32));
  const requirement = requirementId("check-stale");
  const report = contractDetail({
    worktree: "/repo/copyable-worktree",
    worktreeState: "unavailable",
    gateDetails: [
      {
        gate: "verified",
        index: 1,
        requirement: requirementId("check-fail"),
        current: { kind: "attested", verdict: "unsatisfied", summary: "Build failed", at },
      },
      {
        gate: "verified",
        index: 2,
        requirement,
        current: {
          kind: "stale",
          priorVerdict: "satisfied",
          reason: { kind: "snapshot-changed", previousSnapshot, currentSnapshot },
        },
      },
      { gate: "verified", index: 3, requirement: requirementId("check-missing"), current: { kind: "missing" } },
    ],
    blockedBy: [{ contractId: contractId("kei/prerequisite"), state: "abandoned" }],
    warnings: ["checkout unavailable: checkout read failed"],
  });
  const expected = [
    "verification #1 \u00b7 current \u00b7 unsatisfied",
    "verification #2 \u00b7 stale \u00b7 snapshot changed abcdef01 -> abcdef02",
    "verification #3 \u00b7 missing",
    "kei/prerequisite \u00b7 abandoned",
    "worktree  /repo/copyable-worktree",
    "workspace  unavailable",
    "checkout unavailable: checkout read failed",
    "verification #1 summary\n    Build failed",
  ];
  for (const phase of ["bound", "claimed"] as const) {
    const text = renderKanshiText({ ...report, phase });
    let previous = -1;
    for (const fact of expected) {
      const position = text.indexOf(fact);
      assert.ok(position > previous, `${phase} retains ordered fact: ${fact}`);
      previous = position;
    }
  }
  const receipt = placementLines({
    placed: false,
    reason: "gates-unsatisfied",
    unmet: [{ gate: "verified", requirement, state: "stale", staleReason: "snapshot-changed" }],
  }).join("\n");
  assert.match(receipt, /check-stale stale \(snapshot changed\)/u);
  assert.doesNotMatch(receipt, /abcdef/u);
});

test("history renders known subject kinds safely and keeps unknown kinds literal", () => {
  const unknown = '[["future-kind","opaque identity"]]';
  const text = renderContractHistory({
    kind: "contract",
    contractId: contractId("kei/history"),
    events: ['[["document","opaque\\u0001identity"]]', unknown].map((subject, index) => ({
      kind: "attestation",
      id: String(index + 1),
      at: "2026-11-09T13:03:00Z",
      gate: gate("verified"),
      requirement: requirementId("check-build"),
      verdict: "satisfied",
      subject,
    })),
  });
  assert.match(text, /subject document opaque\ufffdidentity/u);
  assert.ok(text.includes(`subject ${unknown}`));
});
