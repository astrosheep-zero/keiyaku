import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { appendActivity, beginTurn } from "../src/akuma/heart/index.js";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { parseAkumaId } from "../src/akuma/identity.js";
import { projectFact } from "../src/akuma/projection.js";
import { AgentEventChannel } from "../src/akuma/provider.js";
import { createAcpEventState } from "../src/akuma/providers/acp/events.js";
import { emitAntigravityUpdate } from "../src/akuma/providers/antigravity/events.js";
import { emitClaudeMessage } from "../src/akuma/providers/claude/events.js";
import { translatePiEvent } from "../src/akuma/providers/pi/events.js";
import { ToolObservations } from "../src/akuma/providers/tool-observations.js";
import { summarizeFrontier } from "../src/akuma/status-projection.js";
import { compactTimelineItem } from "../src/akuma/timeline-text.js";
import { renderAkumaHelp } from "../src/cli/commands/akuma-grammar.js";
import { renderContractHelp } from "../src/cli/commands/contract-help.js";
import { historyText } from "../src/cli/render/akuma-activity.js";
import { renderContractHistory } from "../src/cli/render/contract-history.js";
import { renderDebtShow, renderDebtUpdate, renderDoctor } from "../src/cli/render/debt.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { changeId, contractId, gate, requirementId, snapshotId } from "../src/core/facts/types.js";
import { dependencyKeySet } from "../src/core/subject.js";
import { Keiyaku, type DeliverOutcome } from "../src/index.js";
import type { ContractHistoryEvent } from "../src/library/contract-types.js";
import type { RequirementProblem } from "../src/protocol/result-leaves.js";
import type { Settings } from "../src/settings.js";
import { acceptedReceipt, cliJson, runCli } from "./support/cli-fixtures.js";
import { bornBody } from "./support/akuma-fixtures.js";
import { makeGitRepository } from "./support/git.js";
import { repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import { completedTool, startedTool, turnStarted, AKUMA_ACTIVITY_AT } from "./support/kanshi-activity.js";
import { temporaryDirectory } from "./support/process.js";

const context = { columns: 120, color: false };
const contract = contractId("kei/delivery");
const akuma = parseAkumaId("aku/worker/abcd1234").id;
const delivery = {
  contractId: contract,
  candidate: snapshotId("a".repeat(40)),
  integration: snapshotId("b".repeat(40)),
  contentId: changeId("0".repeat(40)),
};
const movement = {
  placed: true,
  before: snapshotId("c".repeat(40)),
  after: delivery.integration,
  target: "refs/heads/main",
} as const;
const waitingReview: RequirementProblem = {
  gate: gate("reviewed"), requirement: requirementId("gate:reviewed"), state: "missing",
};

function deliveryText(fields: Partial<Extract<DeliverOutcome, { kind: "accepted" }>> = {}): string {
  return renderVerb("deliver", { selector: contract }, {
    kind: "returned", value: acceptedReceipt("deliver", { ...delivery, ...fields }),
  }, { ...context, recoveryCoordinates: { cwd: "/repo" } });
}

test("Akuma status leads with the selected alias and current work, above copyable coordinates", () => {
  const value = {
    kind: "akuma", id: akuma, life: "running", cwd: "/work/repo", provider: "fixture", contract,
    turn: "turn/3", turnTiming: { startedAt: AKUMA_ACTIVITY_AT, lastActivityAt: "2026-01-01T10:00:06.000Z" },
    surveillants: ["watcher"],
  } as const;
  const result = { kind: "returned", value } as const;
  const narrow = { ...context, columns: 24, now: Date.parse(AKUMA_ACTIVITY_AT) + 8_000 };
  assert.equal(renderVerb("status", { selector: "@solver" }, result, { ...narrow, owner: "watcher" }), [
    "● @solver  running turn/3 · 8s elapsed · active 2s ago · watching",
    `  ${akuma} · ${contract}`,
    "  /work/repo",
  ].join("\n"));
  assert.equal(renderVerb("status", { selector: akuma }, result, { ...narrow, owner: "other" }), [
    `● ${akuma}  running turn/3 · 8s elapsed · active 2s ago`,
    `  ${contract}`,
    "  /work/repo",
  ].join("\n"));
});

test("Contract history summarizes journal events while exact reads retain the historical terms", () => {
  const previous = "# Historical terms\n\n## Intent\nOriginal intent.\n\n## Region\n~~~\nsrc/a.ts\n~~~\n";
  const document = previous.replace("src/a.ts", "src/a.ts\nsrc/b.ts");
  const initial = {
    kind: "bind", id: "1", at: "2026-09-28T15:18:00Z", start: snapshotId("1".repeat(40)),
    target: "refs/heads/main", document: previous, gates: [gate("verified"), gate("reviewed")],
    requirements: {}, after: [],
  } as const satisfies ContractHistoryEvent;
  const amend = {
    kind: "amend", id: "2", at: "2026-09-28T15:19:00Z", document, gates: [gate("reviewed")],
    changes: { sections: ["Region"], insertions: 1, deletions: 0, gatesRemoved: [gate("verified")] },
    requirements: {}, after: [],
  } as const satisfies ContractHistoryEvent;
  const sha = "a".repeat(64);
  const dispatches = [
    { at: "2026-09-28T15:20:01Z", akumaId: akuma, aliases: ["@alpha"] },
    { at: "2026-09-28T15:20:40Z", akumaId: parseAkumaId("aku/worker/2222bbbb").id, aliases: ["@beta"] },
  ].map((event) => ({ kind: "dispatch" as const, ...event }));
  const timeline = renderContractHistory({
    kind: "contract", contractId: contract,
    events: [
      initial, amend, ...dispatches,
      {
        kind: "attestation", id: "3", at: "2026-09-28T15:21:00Z", gate: gate("reviewed"),
        requirement: requirementId("gate:reviewed"), verdict: "unsatisfied",
        subject: `[["document","document:sha256:${sha}"]]`, summary: "Missing cleanup.\nSecond line omitted.",
      },
      {
        kind: "deliver", id: "4", at: "2026-09-28T15:22:00Z", ...delivery,
        predecessor: movement.before, note: "Fixed parser cleanup.", requireBranchesToBeUpToDate: true,
      },
    ],
    dispatches: { kind: "unavailable", category: "authority-corruption", diagnostic: "Dispatch has invalid fields" },
  });
  const facts = [
    "bound to main @ 1111111", "amended Region (+1 -0) · gates -verify", "dispatched @alpha, @beta",
    "× review — Missing cleanup.", "delivered aaaaaaa — Fixed parser cleanup.",
    "Dispatch history unavailable · authority-corruption · Dispatch has invalid fields",
  ];
  let previousPosition = -1;
  for (const fact of facts) {
    const position = timeline.indexOf(fact);
    assert.ok(position > previousPosition, fact);
    previousPosition = position;
  }
  assert.doesNotMatch(timeline, /Second line omitted|Original intent|a{64}/u);

  const exact = { kind: "contract-exact", contractId: contract, event: amend, previousDocument: previous } as const;
  const diff = renderContractHistory(exact);
  assert.match(diff, /changed  Region \(\+1 -0\) · gates -verify[\s\S]*\+src\/b\.ts/u);
  assert.doesNotMatch(diff, /Original intent/u);
  const longTerms = document + "historical line\n".repeat(150) + "end of historical terms\n";
  const full = renderContractHistory({ ...exact, event: { ...amend, document: longTerms } }, { full: true });
  const indented = longTerms.trimEnd().split("\n").map((line) => line ? `  ${line}` : "").join("\n");
  assert.ok(full.includes(indented));
});

test("Debt show and doctor keep complete body and native prerequisite facts", () => {
  const id = "debt/root";
  const body = "## Plan\n\n- first line\n  second line";
  const shown = renderDebtShow({
    kind: "present", id, title: "Root", state: "open", priority: 2, body, note: "new note",
    createdAt: "2026-08-12T00:00:00.123Z", updatedAt: "2026-08-12T00:01:00.456Z",
    needs: [{ id: "debt/child", state: "drop" }, { id: "debt/gone", state: "missing" }],
  });
  assert.match(shown, /^○ debt\/root · open · P2 — Root$/mu);
  assert.match(shown, /^ +needs debt\/child · dropped\n +needs debt\/gone · missing$/mu);
  assert.match(shown, /^ +created  2026-08-12T00:00:00Z$/mu);
  assert.ok(shown.endsWith(`  note  new note\n\n${body}`));
  assert.equal(renderDebtUpdate(id, { kind: "accepted", changes: ["note"] }), `✓ updated  ${id} · note`);
  assert.equal(renderDebtUpdate(id, { kind: "accepted" }), `✓ unchanged  ${id}`);

  assert.match(renderDebtShow({ kind: "missing", id }), /show refused[\s\S]*debt missing/u);
  assert.equal(renderDebtShow({ kind: "absent" }), "debt world absent");
  assert.equal(renderDoctor({ kind: "present" }), "✓ doctor  healthy");
  const issues = renderDoctor({
    kind: "present", issues: [
      { kind: "missing-target", debtId: id, target: "debt/gone" },
      { kind: "cycle", debts: [id, "debt/child"] },
    ],
  });
  assert.match(issues, /^! doctor\n! missing-target debt\/root needs debt\/gone\n! cycle needs debt\/root debt\/child$/u);
});

test("delivery preserves admission across accepted, gates-refused and retry placement", () => {
  const cases = [
    {
      placement: { ...movement, diff: " file.txt | 1 +" },
      headline: /^✓ delivered +kei\/delivery \(aaaaaaa -> bbbbbbb\)$/mu,
      detail: /placed -> main \(ccccccc\.\.bbbbbbb\)\n +file\.txt \| 1 \+/u,
    },
    {
      placement: {
        placed: false, reason: "gates-unsatisfied", unmet: [
          { gate: gate("verified"), requirement: requirementId("check-one"), index: 1, state: "unsatisfied", summary: "build failed" },
          waitingReview,
        ],
      },
      headline: /^✓ delivered +kei\/delivery \(aaaaaaa -> bbbbbbb\)$/mu,
      detail: /not placed · verification #1 failed · awaiting review\n +verification #1 summary\n +build failed$/u,
    },
    {
      placement: { placed: false, reason: "retry", diagnostic: "unable to create lock" },
      headline: /^\? deliver retry +kei\/delivery$/mu,
      detail: /admitted +deliver\n +not placed · retry\n +diagnostic\n +unable to create lock$/u,
    },
  ] as const;
  for (const { placement, headline, detail } of cases) {
    const text = deliveryText({ placement });
    assert.match(text, headline);
    assert.match(text, detail);
    assert.doesNotMatch(text, /Automatically placed|Unblocked/u);
  }
});

test("continuation separates claimed and unblocked dependents from a child's conflict", () => {
  const child = contractId("kei/conflicted-child");
  const gated = contractId("kei/gated-child");
  const text = deliveryText({
    placement: movement,
    continuation: {
      claimed: [contractId("kei/landed-child")],
      undelivered: [contractId("kei/untendered-child")],
      stopped: [
        { contractId: child, reason: "integration-conflict" },
        { contractId: gated, reason: "gates-unsatisfied", unmet: [
          waitingReview,
          { gate: gate("audit"), requirement: requirementId("gate:audit"), state: "applicability-pending", priorVerdict: "satisfied" },
        ] },
      ],
    },
  });
  assert.match(text, /placed -> main[^\n]*\n +dependent +kei\/conflicted-child\n +not placed · integration conflict/u);
  assert.match(text, /Automatically placed\n +✓ kei\/landed-child\n\n +Unblocked/u);
  assert.match(text, /kei\/gated-child · awaiting review · audit applicability pending \(recorded satisfied\)/u);
  assert.match(text, /○ kei\/untendered-child · undelivered/u);
  assert.doesNotMatch(text, /^ +available +/mu, "child evidence does not offer a fresh parent tender");
});

test("a satisfied review retains its admission and diagnostic when placement fails", () => {
  const text = renderVerb("review", { selector: contract, verdict: "satisfied", summary: "reviewed the diff" }, {
    kind: "returned",
    value: acceptedReceipt("review", {
      contractId: contract, verdict: "satisfied", subject: dependencyKeySet([]),
      placement: { placed: false, reason: "failed", diagnostic: "fatal: could not read remote repository" },
    }),
  }, context);
  assert.deepEqual(text.split("\n"), [
    "× review failed  kei/delivery · satisfied", "  admitted  review", "  not placed · failed",
    "  diagnostic", "  fatal: could not read remote repository",
  ]);
});

test("delivery preview shows target lag without inventing absent check evidence", () => {
  const text = renderVerb("deliver", { selector: contract, dryRun: true }, {
    kind: "returned",
    value: acceptedReceipt("deliver-preview", {
      ...delivery, scope: { filesChanged: 1 },
      target: { kind: "placeable", ref: movement.target, head: movement.before, behind: 3 },
    }),
  }, context);
  assert.deepEqual(text.split("\n").map((line) => line.trim().replace(/ +/gu, " ")), [
    "deliver (dry-run) accepted kei/delivery", "scope 1 file changed", "target placeable · main · ccccccc · behind 3",
  ]);
});

test("conflict handoff retains the workspace, exact paths and recoverable base", () => {
  const handoff: Extract<DeliverOutcome, { kind: "handoff" }> = {
    kind: "handoff", contractId: contract, targetHead: movement.before,
    conflictPaths: ["a.txt", "b.txt"], worktreePath: "/repo/.keiyaku/wt/x", handoffBase: delivery.candidate,
  };
  const text = renderVerb("deliver", { selector: contract, materializeConflict: true },
    { kind: "returned", value: handoff }, { ...context, recoveryCoordinates: { cwd: "/repo" } });
  assert.deepEqual(text.split("\n"), [
    `deliver conflict handoff  ${contract}`, `  workspace  ${handoff.worktreePath}`,
    "  target head  ccccccc", "  delivery  none", "  conflict  a.txt", "  conflict  b.txt",
    "  handoff base  aaaaaaa", "  available  deliver with includeDirty",
  ]);
});

test("recovery hints preserve the operation, options and native refusal", () => {
  const dirty = { kind: "dirty-workspace" } as const;
  const verify = renderVerb("verify", { selector: contract }, {
    kind: "returned", value: { kind: "refused", contractId: contract, reason: dirty },
  }, context);
  const preview = renderVerb("deliver", { selector: contract, dryRun: true }, {
    kind: "returned", value: { kind: "blocked", contractId: contract, reason: dirty },
  }, context);
  const conflict = renderVerb("verify", { selector: contract }, {
    kind: "returned", value: {
      kind: "refused", contractId: contract,
      reason: { kind: "integration-conflict", targetHead: movement.before, conflictPaths: ["a.ts"] },
    },
  }, context);
  const outdated = deliveryText({ placement: { placed: false, reason: "not-based-on-target" } });
  const cases = [
    [verify, "available  verify with includeDirty"],
    [preview, "available  deliver with dryRun and includeDirty"],
    [conflict, "available  deliver with materializeConflict and includeDirty"],
    [outdated, "not placed · not based on target (git.requireBranchesToBeUpToDate)"],
  ] as const;
  for (const [text, ending] of cases) assert.ok(text.endsWith(ending), text);
});

test("short Git display disambiguates colliding candidate and integration coordinates", () => {
  const candidate = snapshotId(`aaaaaaa0${"0".repeat(32)}`);
  const integration = snapshotId(`aaaaaaa1${"0".repeat(32)}`);
  const text = deliveryText({ candidate, integration, placement: { ...movement, before: candidate, after: integration } });
  assert.match(text, /^✓ delivered +kei\/delivery \(aaaaaaa0 -> aaaaaaa1\)$/mu);
  assert.match(text, /^ +placed -> main \(aaaaaaa0\.\.aaaaaaa1\)$/mu);
});

test("CLI bind receipt keeps native hook diagnostics through their recovery text", async (t) => {
  const repo = repositoryWithMain();
  const home = temporaryDirectory(t, "keiyaku-hook-receipt-home-");
  const diagnostic = `${"upstream output\n".repeat(100)}  inspect the recovery log: /retained/hook.log`;
  mkdirSync(join(repo.path, ".keiyaku"), { recursive: true });
  writeFileSync(join(repo.path, ".keiyaku", "settings.json"), JSON.stringify({
    worktree: { create: [{ name: "prepare", timeoutMs: 5000,
      argv: [process.execPath, "-e", `process.stderr.write(${JSON.stringify(diagnostic)}); process.exitCode = 9`],
    }] },
  }));
  const receipt = await runCli(["-C", repo.path, "bind", "-"], {
    cwd: repo.path, environment: { HOME: home, USERPROFILE: home, KEIYAKU_HOME: home },
    readStdin: async () => contractMarkdown("Hook recovery receipt", {
      Intent: "Expose a failed local managed hook's supplied diagnostic and keep the hook evidence.",
      Design: "Reconcile one appointment.", Region: "file.txt",
    }),
  });
  assert.equal(receipt.exit, 3, receipt.stderr || receipt.stdout);
  assert.match(receipt.stdout, /^  admitted  bind$/mu);
  assert.match(receipt.stdout, /^  error\n  worktree-hook-failed:/mu);
  const payload = ["exit 9", "stderr:", ...diagnostic.split("\n")].map((line) => `  ${line}`).join("\n");
  assert.ok(receipt.stdout.includes(payload.slice(2)));
  assert.doesNotMatch(receipt.stdout, /^  available  /mu, "hook prose is not interpreted as a recovery call");
});

test("verification hook names escape controls without changing supplied evidence", () => {
  const name = "prepare\nphase\u001b[31m";
  const value = acceptedReceipt("verify", {
    contractId: contract, snapshot: delivery.integration, verdict: "incomplete",
    checks: [{
      status: "stopped", index: 1, requirement: "check-one",
      stop: { kind: "environment-hook-failure", name, diagnostic: "exit 17" },
    }],
  });
  const text = renderVerb("verify", { selector: contract }, { kind: "returned", value }, context);
  const encoded = /^  name  (.+)$/mu.exec(text)?.[1];
  assert.ok(encoded);
  assert.equal(JSON.parse(encoded), name);
  assert.doesNotMatch(text, /\u001b/u);
  assert.match(text, /exit 17/u);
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
    'run $ # setup set -eu cd /tmp A=one export B="two words" cd src && npm test echo after',
  );
});

test("Claude, Pi, and Antigravity shell calls share headline previews and exact history", async () => {
  const claude = `/bin/zsh -lc 'rg -n TODO src'`;
  const pi = "sed -n '1,40p' docs/README.md";
  const antigravity = `bash -c 'find src -type f'`;
  const channel = new AgentEventChannel();
  const emit = channel.emit.bind(channel);
  emitClaudeMessage({
    type: "assistant", message: { content: [{ type: "tool_use", id: "c", name: "Bash", input: { command: claude } }] },
  } as SDKMessage, channel, new ToolObservations(emit));
  translatePiEvent({ type: "tool_execution_start", toolCallId: "p", toolName: "bash", args: { command: pi } },
    { answer: "", assistantSeen: false, tools: new ToolObservations(emit) }, emit);
  emitAntigravityUpdate({
    sessionUpdate: "tool_call", name: "run_command", toolCallId: "a", title: "display title", rawInput: { CommandLine: antigravity },
  }, createAcpEventState(emit), emit);
  channel.end();
  const rows = [];
  for await (const event of channel) {
    rows.push(projectFact({ kind: "activity", sequence: rows.length + 2, turnSequence: 1, at: AKUMA_ACTIVITY_AT, event }));
  }
  assert.equal(rows.length, 3);
  const expected = [[claude, "$ rg -n TODO src"], [pi, "$ sed -n '1,40p' docs/README.md"], [antigravity, "$ find src -type f"]] as const;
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
  assert.equal(compactTimelineItem(row).text, "$ cat incomple…");
  assert.equal(historyText({ kind: "akuma-activity", akumaId: akuma, row }, {}), `run $ ${command}`);
});

test("generic tool previews keep primary payloads and compact structured evidence", () => {
  const code = JSON.stringify({ code: 'const value = "quoted";\ntext(value);' });
  const cases = [
    [code, false, 'tool const value = "quoted"; text(value);'],
    [code.slice(0, -2) + "\\", true, 'tool const value = "quoted"; text(value);…'],
    [JSON.stringify({ alpha: 1, beta: "x", gamma: [true, null] }), false, "tool alpha=1 beta=x gamma=[true,null]"],
  ] as const;
  for (const [json, truncated, expected] of cases) {
    const row = completedTool(2, "tool", { kind: "other", input: truncated ? { json, truncated } : { json } });
    assert.equal(compactTimelineItem(row).text, expected);
  }
});

test("compact budgets count whole graphemes and leave file coordinates intact", () => {
  const unit = "👩‍💻";
  const payload = unit.repeat(81);
  const clipped = `${unit.repeat(80)}…`;
  const path = `/work/${"source/".repeat(30)}nested.ts`;
  const cases = [
    [startedTool(2, "bash", { kind: "run", command: payload }), `$ ${clipped}`],
    [startedTool(3, "grep", { kind: "search", query: payload, path }), `search ${clipped} · ${path}`],
    [completedTool(4, "read", { kind: "read", path, offset: 7, limit: 4 }), `read ${path} · L7-10`],
  ] as const;
  for (const [row, expected] of cases) assert.equal(compactTimelineItem(row).text, expected);
  const thought = compactTimelineItem({
    kind: "thought", sequence: 5, turnSequence: 1, at: AKUMA_ACTIVITY_AT, text: "**Plan**\n\nLook at\n the tests.",
  });
  assert.equal(thought.text, "Plan — Look at the tests.");
});

test("paged CLI history distinguishes authored ellipsis from display omission", async (t) => {
  const { path: cwd } = makeGitRepository();
  const home = temporaryDirectory(t, "keiyaku-preview-home-");
  const { allocated, holder, body } = await bornBody(cwd, "aabb1234", AKUMA_ACTIVITY_AT);
  try {
    const turn = await beginTurn(allocated.paths, { bodySequence: body.sequence, startedAt: AKUMA_ACTIVITY_AT });
    const prefix = `${"a".repeat(159)}…`;
    const stored = [prefix, `${prefix}LOST`];
    const ids: number[] = [];
    for (const text of stored) {
      ids.push(await appendActivity(allocated.paths, {
        turnSequence: turn.sequence, at: AKUMA_ACTIVITY_AT, event: { type: "assistant", text },
      }));
    }
    const runtime = { cwd, environment: { HOME: home, USERPROFILE: home, KEIYAKU_HOME: home } };
    const history = await runCli(["history", allocated.id], runtime);
    assert.equal(history.exit, 0, history.stderr);
    assert.ok(history.stdout.endsWith(`● #${ids[0]}\n       │ ${prefix}\n       ● #${ids[1]}\n       │ ${prefix}…\n`));
    const exact = await runCli(["history", allocated.id, "--id", String(ids[1])], runtime);
    assert.equal(exact.exit, 0, exact.stderr);
    assert.equal(exact.stdout, `said: ${stored[1]}`);
    const native = await Keiyaku.for(runtime).history({ selector: allocated.id, item: String(ids[1]) });
    const json = await runCli(["history", allocated.id, "--id", String(ids[1]), "--json"], runtime);
    assert.equal(json.exit, 0, json.stderr);
    assert.equal(json.stdout, `${JSON.stringify(native)}\n`);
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
  const encoded = /^  project  read · (.+)$/mu.exec(text.stdout)?.[1];
  assert.ok(encoded);
  assert.doesNotMatch(encoded, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  assert.equal(JSON.parse(encoded), realpathSync.native(project));
  assert.equal(json.value.scopes.project.path, realpathSync.native(project));
});

test("standalone Contract and Debt catalogues put titles first and keep native status", () => {
  const text = renderVerb("ls", { selector: "kei/" }, {
    kind: "returned",
    value: { kind: "contract-catalogue", rows: [
      { id: contract, title: "Awaiting evidence", phase: "bound", delivered: true },
      { id: contractId("kei/new"), phase: "bound" },
      { id: contractId("kei/landed"), title: "Landed", phase: "claimed", delivered: true },
      { id: contractId("kei/stopped"), title: "Stopped", phase: "abandoned", delivered: true },
    ], skipped: 1, more: true },
  }, context);
  assert.equal(text, [
    "CONTRACTS", "",
    "  ⧗  Awaiting evidence", `     ${contract} · bound · delivered`, "",
    "  ○  title unavailable", "     kei/new · bound · undelivered", "",
    "  ✓  Landed", "     kei/landed · accepted", "",
    "  ×  Stopped", "     kei/stopped · abandoned · delivered",
    "  ! 1 journal skipped", "  …",
  ].join("\n"));

  const debts = renderVerb("ls", { selector: "debt/" }, {
    kind: "returned",
    value: { kind: "debt-catalogue", rows: [
      { id: "debt/ready", title: "Ready for work", priority: 1, disposition: "ready" },
      { id: "debt/blocked", title: "Waiting to start", priority: 2, disposition: "blocked" },
    ], more: true },
  }, context);
  assert.equal(debts, [
    "DEBTS", "",
    "  ○  P1  Ready for work", "     debt/ready", "",
    "  ‖  P2  Waiting to start", "     debt/blocked · blocked",
    "  …",
  ].join("\n"));
});

test("leaf help surfaces recognized settings and clean target movement", () => {
  assert.match(renderContractHelp("settings"), /verification\.mode[\s\S]*\bplugins\b/u);
  assert.match(renderContractHelp("deliver"), /clean target movement reintegrates automatically/u);
  assert.match(renderContractHelp("review"), /keeps its review across rebase or clean target movement/u);
  assert.match(renderAkumaHelp("surveil"), /tell subscribe you automatically across turns/u);
});
