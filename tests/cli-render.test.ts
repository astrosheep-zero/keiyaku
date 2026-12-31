import { summarizeFrontier } from "../src/akuma/status-projection.js";
import {
  acceptedReceipt,
  contractDetail,
  contractReport,
  cliJson,
  runCli,
} from "./support/cli-fixtures.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  changeId,
  contractId,
  type SnapshotId,
  gate,
  requirementId,
  snapshotId,
} from "../src/core/facts/types.js";
import { dependencyKeySet } from "../src/core/subject.js";
import {
  historyText as nativeHistoryText,
  snapshotText,
} from "../src/cli/render/akuma-activity.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { renderContractHelp } from "../src/cli/commands/contract-help.js";
import { renderAkumaHelp } from "../src/cli/commands/akuma.js";
import { akumaStatusSchema } from "../src/akuma/akuma.js";
import type { LiveStatusObservation } from "../src/akuma/akuma-observe.js";
import { type ActivityRow, type ToolRow } from "../src/akuma/projection.js";
import type { AkumaObservation, DeliverOutcome } from "../src/index.js";
import type { RequirementProblem } from "../src/protocol/result-leaves.js";
import type { Placed } from "../src/protocol/completion.js";
import { renderKanshiText } from "../src/cli/render/kanshi.js";
import {
  activityAkumaRow,
  akumaWorldReport,
  completedTool,
  startedTool,
  turnStarted,
  AKUMA_ACTIVITY_AT,
} from "./support/kanshi-activity.js";
import { bornBody } from "./support/akuma-fixtures.js";
import { makeGitRepository } from "./support/git.js";
import { temporaryDirectory } from "./support/process.js";
import { contractMarkdown } from "./support/markdown.js";
import { appendActivity, beginTurn } from "../src/akuma/heart/index.js";
import type { Settings } from "../src/settings.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import {
  renderDebtList,
  renderDebtMutation,
  renderDebtShow,
  renderDebtUpdate,
  renderDoctor,
} from "../src/cli/render/debt.js";
import type { DebtDetail, DebtList, DebtSummary } from "../src/debt/index.js";
import { renderContractHistory } from "../src/cli/render/contract-history.js";
import type { ContractHistoryEvent } from "../src/library/contract-types.js";
import { compactTimelineItem } from "../src/akuma/timeline-text.js";

test("canceled outcomes render as canceled in CLI history and snapshots", () => {
  const row = {
    kind: "outcome" as const,
    sequence: 2,
    turnSequence: 1,
    at: AKUMA_ACTIVITY_AT,
    outcome: { kind: "canceled" as const },
  };
  assert.equal(
    nativeHistoryText(
      {
        kind: "akuma-exact",
        akumaId: parseAkumaId("aku/claude/1234abcd").id,
        outcome: { state: "canceled", turn: `turn/${row.turnSequence}`, at: row.at },
      },
      { id: "turn/1" }
    ),
    "canceled",
  );
});

const DIRECT_BIRTH = { origin: { kind: "direct" }, caller: { kind: "unknown" } } as const;

function observation(status: LiveStatusObservation["status"]): AkumaObservation {
  const { birth: _birth, ...facts } = status;
  return facts;
}

/** Shared text projection context for the native Contract result family. */
const RECEIPT_CONTEXT = { columns: 120, color: false } as const;

/** Delivery identity is already the published wire shape, not a journal projection. */
function deliveryIdentity(candidate: SnapshotId = snapshotId("tender")) {
  return { candidate, integration: snapshotId("integration"), contentId: changeId("0".repeat(40)) };
}

function movement(overrides: Partial<Placed> = {}): Placed {
  return {
    placed: true,
    after: snapshotId("4".repeat(40)),
    before: snapshotId("3".repeat(40)),
    target: "refs/heads/main",
    ...overrides,
  };
}

function placedDelivery(
  integration: SnapshotId = snapshotId("4".repeat(40)),
  predecessor: SnapshotId = snapshotId("3".repeat(40)),
) {
  return { integration, placement: { placed: true as const, after: integration, before: predecessor, target: "refs/heads/main" } };
}

function statusOf(
  id: string,
  life: LiveStatusObservation["status"]["life"],
  rows: readonly ActivityRow[],
  extra: Readonly<Record<string, unknown>> = {},
): LiveStatusObservation["status"] {
  return akumaStatusSchema.parse({
    birth: DIRECT_BIRTH,
    id,
    life,
    kind: "akuma", cwd: "/work/repo", provider: "fixture",
    ...summarizeFrontier(rows, life === "running" ? 1 : undefined),
    ...extra,
  });
}

function openRows(rows: readonly ActivityRow[]): readonly ActivityRow[] {
  return [turnStarted(1), ...rows];
}

/** One generic tool row carrying the admitted bounded argument preview an adapter retains. */
function genericTool(
  sequence: number,
  name: string,
  input?: Readonly<{ json: string; truncated?: true }>,
): ToolRow {
  return completedTool(sequence, name, {
    kind: "other",
    ...(input === undefined ? {} : { input }),
  });
}

/** The compact preview the shared admission helper builds for structured arguments. */
function preview(value: unknown, truncated = false): Readonly<{ json: string; truncated?: true }> {
  return { json: JSON.stringify(value), ...(truncated ? { truncated: true as const } : {}) };
}

type GenericFixture = readonly [number, string, ReturnType<typeof preview>?];
const genericLines = (rows: readonly GenericFixture[]) =>
  rows.map(([sequence, name, input]) => compactTimelineItem(genericTool(sequence, name, input)).text);

/** One native Debt summary row; scenario deltas are explicit overrides. */
function debtSummary(overrides: Partial<DebtSummary> = {}): DebtSummary {
  return {
    id: "debt/row",
    title: "Debt",
    priority: 2,
    disposition: "ready",
    ...overrides,
  };
}

function debtPage(rows: readonly DebtSummary[], more = false): DebtList {
  return {
    kind: "debt-catalogue",
    rows,
    ...(more ? { more: true as const } : {}),
  };
}

function debtDetail(overrides: Partial<DebtDetail> = {}): DebtDetail {
  return {
    title: "Alpha",
    state: "open",
    priority: 2,
    createdAt: "2026-08-12T00:00:00.123Z",
    updatedAt: "2026-08-12T00:01:00.456Z",
    ...overrides,
  };
}

test("exact Contract history renders complete historical terms", () => {
  const id = contractId("kei/historical-terms");
  const entry = "1";
  const start = snapshotId("a".repeat(40));
  const bytes = "# Historical terms\n\n## Context\nOriginal scope.\n" + Array.from({length: 150}, (_, index) => `historical line ${index}\n`).join("");
  const event: Extract<ContractHistoryEvent, { kind: "bind" }> = {
    kind: "bind",
    id: entry,
    at: "2026-09-28T15:18:31.946Z",
    start,
    document: bytes,
    gates: [],
    requirements: {},
    after: [],
  };
  const history = { kind: "contract" as const, contractId: id, events: [event] };
  const full = renderContractHistory({ kind: "contract-exact", contractId: id, event });
  assert.ok(
    full.includes(
      bytes
        .trim()
        .split("\n")
        .map((line) => (line.length === 0 ? "" : `  ${line}`))
        .join("\n"),
    ),
  );
  assert.ok(full.includes(entry));
  assert.doesNotMatch(renderContractHistory(history), /Historical terms|Original scope/u);
  const unavailable = {
    ...history,
    dispatches: {
      kind: "unavailable" as const,
      category: "authority-corruption" as const,
      diagnostic: "Dispatch has invalid fields: dispatch/broken.json",
    },
  };
  const rendered = renderContractHistory(unavailable);
  assert.ok(rendered.includes("bound to targetless"));
  assert.ok(rendered.includes("! Dispatch history unavailable · authority-corruption · Dispatch has invalid fields: dispatch/broken.json"));
});

test("Contract history timeline summarizes amends, previews reviews/notes, collapses dispatch bursts, and diffs exact amends by default", () => {
  const id = contractId("kei/readable-history");
  const prevDoc = "# Title\n\n## Intent\nOriginal intent.\n\n## Region\n~~~\nsrc/a.ts\n~~~\n";
  const nextDoc = "# Title\n\n## Intent\nOriginal intent.\n\n## Region\n~~~\nsrc/a.ts\nsrc/b.ts\n~~~\n";
  const amendEvent: Extract<ContractHistoryEvent, { kind: "amend" }> = {
    kind: "amend",
    id: "2",
    at: "2026-09-28T15:19:00.000Z",
    changes: {
      sections: ["Region"],
      insertions: 1,
      deletions: 0,
      gatesRemoved: [gate("verified")],
    },
    document: nextDoc,
    gates: [gate("reviewed")],
    requirements: {},
    after: [],
  };
  const sha = "a".repeat(64);
  const timeline = renderContractHistory({
    kind: "contract",
    contractId: id,
    events: [
      {
        kind: "bind",
        id: "1",
        at: "2026-09-28T15:18:00.000Z",
        start: snapshotId("1".repeat(40)),
        target: "refs/heads/main",
        document: prevDoc,
        gates: [gate("verified"), gate("reviewed")],
        requirements: {},
        after: [],
      },
      amendEvent,
      {
        kind: "dispatch",
        at: "2026-09-28T15:20:01.000Z",
        akumaId: parseAkumaId("aku/worker/1111aaaa").id,
        aliases: ["@alpha"],
      },
      {
        kind: "dispatch",
        at: "2026-09-28T15:20:40.000Z",
        akumaId: parseAkumaId("aku/worker/2222bbbb").id,
        aliases: ["@beta"],
      },
      {
        kind: "attestation",
        id: "3",
        at: "2026-09-28T15:21:00.000Z",
        gate: gate("verified"),
        requirement: requirementId("verification:sha256:abc"),
        position: 1,
        requirementCount: 1,
        verdict: "satisfied",
        subject: `[["snapshot","${"c".repeat(40)}"]]`,
      },
      {
        kind: "attestation",
        id: "4",
        at: "2026-09-28T15:22:00.000Z",
        gate: gate("reviewed"),
        requirement: requirementId("gate:reviewed"),
        verdict: "unsatisfied",
        subject: `[["change","${"d".repeat(40)}"],["document","document:sha256:${sha}"]]`,
        summary: "Missing edge-case cleanup in parser.\nSecond line omitted.",
      },
      {
        kind: "deliver",
        id: "5",
        at: "2026-09-28T15:23:00.000Z",
        candidate: snapshotId("e".repeat(40)),
        integration: snapshotId("f".repeat(40)),
        contentId: changeId("2".repeat(40)),
        predecessor: snapshotId("3".repeat(40)),
        note: "Fixed parser cleanup and verified tests.",
        requireBranchesToBeUpToDate: true,
      },
    ],
  });
  assert.ok(timeline.includes("bound to main @ 1111111 · gates verify, review"));
  assert.ok(timeline.includes("amended Region (+1 -0) · gates -verify"));
  assert.ok(timeline.includes("dispatched @alpha, @beta"));
  assert.ok(timeline.includes("✓ verify (ccccccc)"));
  assert.ok(timeline.includes("× review — Missing edge-case cleanup in parser."));
  assert.doesNotMatch(timeline, new RegExp(sha, "u"));
  assert.ok(timeline.includes("delivered eeeeeee — Fixed parser cleanup and verified tests."));

  const exactDiff = renderContractHistory({
    kind: "contract-exact",
    contractId: id,
    event: amendEvent,
    previousDocument: prevDoc,
  });
  assert.ok(exactDiff.includes("changed  Region (+1 -0) · gates -verify"));
  assert.ok(exactDiff.includes("  diff"));
  assert.ok(exactDiff.includes("  +src/b.ts"));
  assert.doesNotMatch(exactDiff, /Original intent\./u);

  const exactFull = renderContractHistory(
    { kind: "contract-exact", contractId: id, event: amendEvent, previousDocument: prevDoc },
    { full: true },
  );
  assert.ok(exactFull.includes("  document"));
  assert.ok(exactFull.includes("  Original intent."));
  assert.ok(exactFull.includes("  src/b.ts"));
});

test("Debt receipts name identity, preserve exact content, and report field changes only", () => {
  const debt = debtDetail({ note: "new note", body: "## Plan\n\n- first line\n  second line\n\n" });
  const id = "debt/alpha";
  const update = renderDebtUpdate(id, {
    kind: "accepted",
    changes: ["note"],
  });
  assert.equal(update, "✓ updated  debt/alpha · note");
  assert.doesNotMatch(update, /diff|updatedAt|debt\/alpha\.md/u);
  const noop = renderDebtUpdate(id, { kind: "accepted" });
  assert.equal(noop, "✓ unchanged  debt/alpha");
  const added = renderDebtMutation("add", { kind: "accepted", id });
  assert.equal(added, "✓ added  debt/alpha");
  const warned = renderDebtMutation("add", {
    kind: "accepted",
    id,
    warnings: ["could not release debt.lock"],
  });
  assert.match(warned, /^  ! warning$/mu);
  assert.match(warned, /^    could not release debt\.lock$/mu);
  const refused = renderDebtMutation("add", {
    kind: "refused",
    reason: "invalid-graph",
    diagnostic: "cycle",
  });
  assert.match(refused, /^× add refused$/mu);
  assert.match(refused, /^  reason  invalid graph$/mu);
  assert.match(refused, /^  detail  cycle$/mu);
  assert.equal(renderDebtMutation("add", { kind: "retry", reason: "busy" }), "? add retry\nbusy");
  const shown = renderDebtShow({ kind: "present", id, ...debt });
  assert.match(shown, /^  created  2026-08-12T00:00:00Z$/mu);
  assert.match(shown, /^  updated  2026-08-12T00:01:00Z$/mu);
  assert.ok(shown.endsWith("  note  new note\n\n## Plan\n\n- first line\n  second line"));
  const noteOnly = renderDebtShow({ kind: "present", id, ...debtDetail({ note: "first\n  nested" }) });
  assert.ok(noteOnly.endsWith("  note\n  first\n    nested"));
  const missing = renderDebtShow({ kind: "missing", id: "debt/gone" });
  assert.match(missing, /^× show refused\n  reason  debt missing\n  debt  debt\/gone/mu);
  assert.match(shown, /debt\/alpha · open · P2 — Alpha/u);
  assert.equal(renderDebtShow({ kind: "absent" }), "debt world absent");
});

test("show dispatches missing native identities to their own renderer", () => {
  const contract = renderVerb("show", { selector: "kei/gone" }, {
    kind: "returned", value: { kind: "missing", id: contractId("kei/gone") },
  }, RECEIPT_CONTEXT);
  assert.match(contract, /contract missing/u);
  assert.match(contract, /kei\/gone/u);
  const debt = renderVerb("show", { selector: "debt/gone" }, {
    kind: "returned", value: { kind: "missing", id: "debt/gone" },
  }, RECEIPT_CONTEXT);
  assert.equal(debt, renderDebtShow({ kind: "missing", id: "debt/gone" }));
});

test("Debt show and doctor render native prerequisite facts", () => {
  const shown = renderDebtShow(
    {
        kind: "present",
        id: "debt/root",
        ...debtDetail({
          title: "Root",
          needs: [
            { id: "debt/child", state: "drop" },
            { id: "debt/gone", state: "missing" },
          ],
        }),
    },
  );
  assert.match(shown, /^○ debt\/root · open · P2 — Root$/mu);
  assert.match(shown, /^ {2}needs debt\/child · dropped$/mu);
  assert.match(shown, /^ {2}needs debt\/gone · missing$/mu);
  assert.equal(renderDoctor({ kind: "present" }), "✓ doctor  healthy");
  const issues = renderDoctor({
    kind: "present",
    issues: [
      { kind: "missing-target", debtId: "debt/a", target: "debt/b" },
      { kind: "self-relation", debtId: "debt/a" },
      { kind: "cycle", debts: ["debt/a", "debt/c"] },
    ],
  });
  assert.match(issues, /^! doctor$/mu);
  assert.match(issues, /^! missing-target debt\/a needs debt\/b$/mu);
  assert.match(issues, /^! self-relation debt\/a needs$/mu);
  assert.match(issues, /^! cycle needs debt\/a debt\/c$/mu);
  assert.equal(renderDoctor({ kind: "absent" }), "debt world absent");
});

test("empty World status has one explicit empty row", () => {
  assert.equal(
    renderKanshiText(
      {
        kind: "world",
        observedAt: "2026-08-12T00:00:00.000Z",
        contracts: { counts: { delivered: 0, undelivered: 0, awaitingReview: 0, awaitingVerification: 0, negativeEvidence: 0, blockedOnPrerequisites: 0 } },
        debts: {},
        akumas: {},
      },
      { columns: 120, color: false },
    ),
    "○ world empty",
  );
});
test("Debt listings retain empty and absent observations", () => {
  const empty = debtPage([]);
  assert.equal(renderDebtList(empty), "debts  none");
  assert.equal(renderDebtList({ kind: "debt-catalogue", absent: true }), "debt world absent");
  const text = renderDebtList(debtPage([debtSummary({ id: "debt/one-row", title: "One row" })], true));
  assert.match(text, /^DEBTS$/mu);
  assert.match(text, /^  ○  P2 · One row\n {5}debt\/one-row · ready$/mu);
  assert.ok(text.endsWith("\n…"));
});


test("selected Contract roster preserves terminal associations and unavailable observations", () => {
  const attached = { id: parseAkumaId("aku/worker/11110001").id, aliases: [parseAkumaAlias("@lead")] };
  const peer = { id: parseAkumaId("aku/worker/22220002").id };
  const report = contractReport(
    contractDetail({
      phase: "claimed",
      akumas: [attached, peer],
      warnings: ["aliases unavailable: Alias read failed"],
    }),
  );
  const text = renderKanshiText(report, { columns: 80, color: false });
  assert.match(text, /aku\/worker\/11110001 \(@lead\)/u);
  assert.match(text, /aku\/worker\/22220002/u);
  assert.match(text, /aliases unavailable: Alias read failed/u);
  assert.match(text, /worktree  \/tmp\/wt/u);
  assert.doesNotMatch(text, /activity|candidate/u);
});

test("a terminal Contract keeps its retained or unavailable target checkout issue visible", () => {
  const retained = renderKanshiText(
    contractReport(
      contractDetail({
        phase: "claimed",
        target: "refs/heads/main",
        warnings: ["checkout behind"],
      }),
    ),
    { columns: 80, color: false },
  );
  assert.match(retained, /^ {2}! checkout behind$/mu);
  assert.match(retained, /^ {2}target  main$/mu);
  assert.match(retained, /workspace  clean/u);
  const unavailable = renderKanshiText(
    contractReport(
      contractDetail({
        phase: "abandoned",
        warnings: ["checkout unavailable: status read failed"],
      }),
    ),
    { columns: 80, color: false },
  );
  assert.match(unavailable, /^ {2}! checkout unavailable: status read failed$/mu);
  assert.match(unavailable, /worktree  \/tmp\/wt/u);
});

test("amend summarizes changed sections and independently changed obligations", () => {
  const text = renderVerb(
    "amend",
    { selector: contractId("kei/changed-terms") },
    {
      kind: "returned",
      value: acceptedReceipt("amend", {
        contractId: contractId("kei/changed-terms"),
        changes: ["Design", "Criteria", "gates", "after"],
      }),
    },
    RECEIPT_CONTEXT,
  );
  assert.equal(text, "✓ amended  kei/changed-terms · changed Design, Criteria, gates, after");
  const unchanged = renderVerb(
    "amend",
    { selector: contractId("kei/unchanged-terms") },
    { kind: "returned", value: acceptedReceipt("amend", { contractId: contractId("kei/unchanged-terms") }) },
    RECEIPT_CONTEXT,
  );
  assert.equal(unchanged, "✓ amended  kei/unchanged-terms · unchanged");
});

test("preview names target lag without inventing absent requirement evidence", () => {
  const contract = contractId("kei/audit-lag");
  const head = snapshotId("a".repeat(40));
  const integrated = snapshotId("b".repeat(40));
  const base = acceptedReceipt("deliver-preview", {
    contractId: contract,
    candidate: head,
    integration: integrated,
    contentId: changeId("0".repeat(40)),
    scope: {},
    target: { kind: "placeable", ref: "refs/heads/main", head, behind: 3 },
  });
  const counted = renderVerb("deliver", { selector: contract, dryRun: true }, { kind: "returned", value: base }, RECEIPT_CONTEXT);
  assert.match(counted, /^ {2}target {2}placeable · main · aaaaaaa · behind 3$/mu);

  const unknown = renderVerb(
    "deliver",
    { selector: contract, dryRun: true },
    {
      kind: "returned",
      value: { ...base, target: { kind: "placeable", ref: "refs/heads/main", head, behind: "unknown" } },
    },
    RECEIPT_CONTEXT,
  );
  assert.match(unknown, /^ {2}target {2}placeable · main · aaaaaaa · behind unknown$/mu);
  assert.doesNotMatch(unknown, /behind 3|not.run|undeclared/u);
});

test("receipt hashes keep colliding identities whole instead of extending prefixes", () => {
  const contract = contractId("kei/hash-collision");
  const tender = snapshotId(`${"a".repeat(7)}0${"0".repeat(32)}`);
  const integration = snapshotId(`${"a".repeat(7)}1${"0".repeat(32)}`);
  const text = renderVerb(
    "deliver",
    { selector: contract },
    {
      kind: "returned",
      value: acceptedReceipt("deliver", {
        contractId: contract,
        ...deliveryIdentity(tender),
        ...placedDelivery(integration, tender),
      }),
    },
    RECEIPT_CONTEXT,
  );
  assert.match(text, /^✓ delivered {2}kei\/hash-collision \(aaaaaaa0 -> aaaaaaa1\)$/mu);
  assert.match(text, /^ {2}placed -> main \(aaaaaaa0\.\.aaaaaaa1\)$/mu);
});

test("CLI bind receipt keeps native hook diagnostics through their recovery text", async (t) => {
  const repo = makeGitRepository();
  repo.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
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

test("Verification create action names stay exact and distinct in text receipts", () => {
  const contract = contractId("kei/hostile-create-name");
  for (const name of ["prepare\nphase\u001b[31m", "prepare phase\u001b[31m"]) {
    const result = acceptedReceipt("verify", {
      contractId: contract,
      snapshot: snapshotId("snapshot"),
      verdict: "incomplete",
      checks: [{
        status: "stopped",
        index: 1,
        requirement: "check-one",
        stop: { kind: "environment-hook-failure", name, diagnostic: "exit 17" },
      }],
    });
    const text = renderVerb("verify", { selector: contract }, { kind: "returned", value: result }, RECEIPT_CONTEXT);
    const prefix = "  name  ";
    const nameLine = text.split("\n").find((line) => line.startsWith(prefix));
    assert.ok(nameLine);
    assert.equal(JSON.parse(nameLine.slice(prefix.length)), name);
    assert.doesNotMatch(text, /\u001b/u);
  }
});

test("delivery distinguishes reused admission and keeps fresh input notes in context", () => {
  const contract = contractId("kei/delivery-admission");
  const fields = {
    contractId: contract,
    ...deliveryIdentity(snapshotId("tender-commit")),
    contentId: changeId("content-id"),
  };
  const fresh = renderVerb(
    "deliver",
    { selector: contract, message: "fresh delivery" },
    { kind: "returned", value: acceptedReceipt("deliver", fields) },
    RECEIPT_CONTEXT,
  );
  assert.match(fresh, /^✓ delivered {2}kei\/delivery-admission \(tender-commit -> integration\)$/mu);
  assert.match(fresh, /^ {2}note\n {2}fresh delivery$/mu);
  const reused = renderVerb(
    "deliver",
    { selector: contract, message: "not newly admitted" },
    { kind: "returned", value: acceptedReceipt("deliver", { ...fields, admission: "reused" }) },
    RECEIPT_CONTEXT,
  );
  assert.match(reused, /^✓ delivered {2}kei\/delivery-admission \(tender-commit -> integration\) · reused$/mu);
  assert.doesNotMatch(reused, /not newly admitted/u);
  assert.doesNotMatch(reused, /admitted {2}deliver/u, "a reused admission is not a fresh one");
});

test("a satisfied review whose placement fails names the satisfied fact once and refuses in outcome words", () => {
  const contract = contractId("kei/review-refused-f911");
  const text = renderVerb(
    "review",
    { selector: contract, verdict: "satisfied", summary: "reviewed the diff" },
    {
      kind: "returned",
      value: acceptedReceipt("review", {
        contractId: contract,
        verdict: "satisfied", subject: dependencyKeySet([]),
        placement: {
          placed: false, reason: "failed",
          diagnostic: "fatal: could not read from remote repository",
        },
      }),
    },
    RECEIPT_CONTEXT,
  );
  assert.deepEqual(text.split("\n"), [
    "× review failed  kei/review-refused-f911 · satisfied",
    "  admitted  review",
    "  not placed · failed",
    "  diagnostic",
    "  fatal: could not read from remote repository",
  ]);
  assert.equal((text.match(/satisfied/gu) ?? []).length, 1, "the satisfied fact prints once");
  assert.doesNotMatch(text, /placement|continuation|reconciliation/u, "no internal phase name appears");
});

test("a gates-refused placement keeps each requirement's evidence and native state", () => {
  const contract = contractId("kei/blocked-review");
  const text = renderVerb(
    "deliver",
    { selector: contract },
    {
      kind: "returned",
      value: acceptedReceipt("deliver", {
        contractId: contract,
        ...deliveryIdentity(),
        placement: { placed: false, reason: "gates-unsatisfied",
          unmet: [
            {
              gate: gate("verified"),
              requirement: requirementId("check-one"),
              state: "unsatisfied",
              summary: "[1 bash exit 1]",
            },
            {
              gate: gate("reviewed"),
              requirement: requirementId("gate:reviewed"),
              state: "stale",
            },
            {
              gate: gate("manual"),
              requirement: requirementId("gate:manual"),
              state: "missing",
            },
          ],
        },
      }),
    },
    RECEIPT_CONTEXT,
  );
  assert.deepEqual(text.split("\n"), [
    "✓ delivered  kei/blocked-review (tender -> integration)",
    "  not placed · verification check-one failed · review stale · awaiting manual",
    "  verification check-one summary",
    "  [1 bash exit 1]",
  ]);
  assert.doesNotMatch(text, /gates-unsatisfied/u, "no refusal kind prints");
});

test("continuation checkout stop keeps its reason after the dependent context", () => {
  const contract = contractId("kei/prerequisite-checkout");
  const dependent = contractId("kei/stopped-checkout-dependent");
  const value = acceptedReceipt("deliver", {
    contractId: contract, ...deliveryIdentity(),
    ...placedDelivery(snapshotId("2".repeat(40)), snapshotId("1".repeat(40))),
    continuation: { stopped: [{ contractId: dependent, reason: "physical-lag" }] },
  });
  const text = renderVerb("deliver", { selector: contract }, { kind: "returned", value }, RECEIPT_CONTEXT);
  assert.deepEqual(text.split("\n").slice(-3), [
    "  placed -> main (1111111..2222222)", `  dependent  ${dependent}`,
    "  not placed · physical lag",
  ]);
});

test("placement receipts append only the witnessed continuation groups", () => {
  const contract = contractId("kei/parent");
  const placed = contractId("kei/landed");
  const waiting = contractId("kei/waiting");
  const undelivered = contractId("kei/untendered");
  const blocked = contractId("kei/still-blocked");
  const prerequisite = contractId("kei/prerequisite");
  const value = acceptedReceipt("deliver", {
    contractId: contract, ...deliveryIdentity(), ...placedDelivery(),
  });
  const render = (result: typeof value) => renderVerb("deliver", { selector: contract }, {
    kind: "returned", value: result,
  }, RECEIPT_CONTEXT);
  const main = render(value);
  assert.doesNotMatch(main, /Automatically placed|Unblocked/u);
  assert.equal(render({ ...value, continuation: { claimed: [placed] } }),
    `${main}\n\n  Automatically placed\n    ✓ ${placed}`);
  assert.equal(render({ ...value, continuation: { undelivered: [undelivered] } }),
    `${main}\n\n  Unblocked\n    ○ ${undelivered} · undelivered`);
  const grouped = render({ ...value, continuation: {
    claimed: [placed], undelivered: [undelivered], stopped: [
      { contractId: waiting, reason: "gates-unsatisfied", unmet: [
        { gate: gate("reviewed"), requirement: requirementId("gate:reviewed"), state: "missing" },
      ] },
      { contractId: blocked, reason: "prerequisites-unsatisfied", blockedBy: [{ contractId: prerequisite, state: "abandoned" }] },
    ],
  } });
  assert.equal(grouped, [
    main,
    `  dependent  ${blocked}`,
    `  not placed · blocked by ${prerequisite} (abandoned)`,
    "", "  Automatically placed", `    ✓ ${placed}`,
    "", "  Unblocked", `    ⧗ ${waiting} · awaiting review`, `    ○ ${undelivered} · undelivered`,
  ].join("\n"));
});

test("unblocked gate rows keep negative, stale, missing and pending applicability evidence", () => {
  const contract = contractId("kei/parent");
  const child = contractId("kei/gated-child");
  const value = acceptedReceipt("deliver", {
    contractId: contract, ...deliveryIdentity(), ...placedDelivery(),
    continuation: { stopped: [{ contractId: child, reason: "gates-unsatisfied", unmet: [
      { gate: gate("verified"), requirement: requirementId("check-1"), index: 1, state: "missing" },
      { gate: gate("verified"), requirement: requirementId("check-3"), index: 3, state: "unsatisfied", summary: "build failed" },
      { gate: gate("reviewed"), requirement: requirementId("gate:reviewed"), state: "stale", staleReason: "candidate-content-changed" },
      { gate: gate("audit"), requirement: requirementId("gate:audit"), state: "applicability-pending", priorVerdict: "satisfied" },
    ] }] },
  });
  const text = renderVerb("deliver", { selector: contract }, { kind: "returned", value }, RECEIPT_CONTEXT);
  assert.ok(text.includes(`✗ ${child} · awaiting verification #1 · verification #3 failed · review stale (candidate changed) · audit applicability pending (recorded satisfied)`));
  assert.match(text, /verification #3 summary\s+build failed/u);
  assert.equal(text.split(child).length, 2);
});

test("two-check unmet evidence shares phrases across placement and unblocked rows", () => {
  const contract = contractId("kei/two-check");
  const child = contractId("kei/two-check-child");
  const renderPlacement = (unmet: readonly RequirementProblem[], diagnostic?: string) =>
    renderVerb("deliver", { selector: contract }, {
      kind: "returned",
      value: acceptedReceipt("deliver", {
        contractId: contract,
        ...deliveryIdentity(),
        placement: {
          placed: false, reason: "gates-unsatisfied", unmet,
          ...(diagnostic === undefined ? {} : { diagnostic }),
        },
      }),
    }, RECEIPT_CONTEXT);
  const missingSecond = renderPlacement([
    { gate: gate("verified"), requirement: requirementId("check-one"), index: 1, state: "stale", staleReason: "snapshot-changed" },
    { gate: gate("verified"), requirement: requirementId("check-two"), index: 2, state: "missing" },
    { gate: gate("reviewed"), requirement: requirementId("gate:reviewed"), state: "unsatisfied" },
  ], "placement evidence");
  assert.ok(missingSecond.includes("  not placed · verification #1 stale (snapshot changed) · awaiting verification #2 · review rejected"));
  assert.match(missingSecond, /diagnostic\s+placement evidence/u);
  const negativeSecond = renderPlacement([
    { gate: gate("verified"), requirement: requirementId("check-two"), index: 2, state: "unsatisfied", summary: "build failed" },
    { gate: gate("reviewed"), requirement: requirementId("gate:reviewed"), state: "unsatisfied" },
  ]);
  assert.ok(negativeSecond.includes("  not placed · verification #2 failed · review rejected"));
  assert.match(negativeSecond, /verification #2 summary\s+build failed/u);
  const bareUnsatisfied = renderPlacement([
    { gate: gate("verified"), requirement: requirementId("check-two"), index: 2, state: "unsatisfied" },
  ]);
  assert.equal(bareUnsatisfied.includes("summary"), false);
  const missingWithSummary = renderPlacement([
    { gate: gate("verified"), requirement: requirementId("check-two"), index: 2, state: "missing", summary: "awaiting evidence" },
  ]);
  assert.match(missingWithSummary, /verification #2 summary\s+awaiting evidence/u);
  const fallback = renderPlacement([
    { gate: gate("verified"), requirement: requirementId(`verification:sha256:${"a".repeat(64)}`), state: "missing" },
    { gate: gate("manual"), requirement: requirementId("gate:manual"), state: "missing" },
  ]);
  assert.ok(fallback.includes("  not placed · awaiting verification sha256:aaaaaaa · awaiting manual"));
  const unblocked = renderVerb("deliver", { selector: contract }, {
    kind: "returned",
    value: acceptedReceipt("deliver", {
      contractId: contract, ...deliveryIdentity(), ...placedDelivery(),
      continuation: { stopped: [{ contractId: child, reason: "gates-unsatisfied", unmet: [
        { gate: gate("verified"), requirement: requirementId("check-two"), index: 2, state: "missing" },
        { gate: gate("reviewed"), requirement: requirementId("gate:reviewed"), state: "unsatisfied" },
      ] }] },
    }),
  }, RECEIPT_CONTEXT);
  assert.ok(unblocked.includes(`✗ ${child} · awaiting verification #2 · review rejected`));
});

test("a retry placement stop keeps the leading delivery admission", () => {
  const contract = contractId("kei/retry-stops-receipt");
  const value = acceptedReceipt("deliver", {
    contractId: contract, ...deliveryIdentity(),
    placement: { placed: false, reason: "retry", diagnostic: "publication-failed: fatal: unable to create lock" },
  });
  const text = renderVerb("deliver", { selector: contract }, { kind: "returned", value }, RECEIPT_CONTEXT);
  assert.match(text, /^\? deliver retry  kei\/retry-stops-receipt$/mu);
  assert.match(text, /admitted {2}deliver\n  not placed · retry\n  diagnostic\n  publication-failed: fatal: unable to create lock$/u);
});

test("a dependent conflict retains the child subject without a parent or fresh-tender recovery call", () => {
  const contract = contractId("kei/completed-parent");
  const dependent = contractId("kei/conflicted-dependent");
  const value = acceptedReceipt("deliver", {
    contractId: contract, ...deliveryIdentity(), ...placedDelivery(),
    continuation: { stopped: [{ contractId: dependent, reason: "integration-conflict" }] },
  });
  const text = renderVerb("deliver", { selector: contract }, { kind: "returned", value }, {
    ...RECEIPT_CONTEXT, recoveryCoordinates: { cwd: "/repo" },
  });
  assert.match(text, /dependent  kei\/conflicted-dependent\n  not placed · integration conflict/u);
  assert.doesNotMatch(text, /^  available  /mu);
});

test("every supplied checkout lag remains visible even without placement", () => {
  const contract = contractId("kei/retained-checkout");
  const warnings = ["target-checkout-retained: /repo: refs/heads/main: kept", "target-checkout-retained: /repo/.keiyaku/wt/fridge: refs/heads/main: kept"] as const;
  for (const placement of [movement(), undefined]) {
    const value = acceptedReceipt("review", { contractId: contract, verdict: "satisfied", subject: dependencyKeySet([]), warnings, ...(placement === undefined ? {} : { placement }) });
    const text = renderVerb("review", { selector: contract, verdict: "satisfied", summary: "Confirmed" }, {
      kind: "returned", value,
    }, RECEIPT_CONTEXT);
    assert.match(text, /^✓ reviewed  kei\/retained-checkout · satisfied$/mu);
    assert.equal(text.includes("  placed -> main ("), placement !== undefined);
    for (const warning of warnings) assert.ok(text.includes(`  warning\n  ${warning}`));
  }
});

test("dirty capture hints keep the requested operation and options", () => {
  const id = contractId("kei/dirty");
  const reason = { kind: "dirty-workspace" } as const;
  const verify = renderVerb("verify", { selector: id }, {
    kind: "returned", value: { kind: "refused", contractId: id, reason },
  }, RECEIPT_CONTEXT);
  assert.ok(verify.endsWith("  available  verify with includeDirty"));
  const preview = renderVerb("deliver", { selector: id, dryRun: true }, {
    kind: "returned", value: { kind: "blocked", contractId: id, reason },
  }, RECEIPT_CONTEXT);
  assert.ok(preview.endsWith("  available  deliver with dryRun and includeDirty"));
});

test("materialized conflict text keeps the exact recovery projection", () => {
  const result: Extract<DeliverOutcome, { kind: "handoff" }> = {
    kind: "handoff",
    contractId: contractId("kei/conflicted"),
    targetHead: snapshotId("b".repeat(40)),
    conflictPaths: ["a.txt", "b.txt"],
    worktreePath: "/repo/.keiyaku/wt/x",
    handoffBase: snapshotId("a".repeat(40)),
  };
  const text = renderVerb("deliver", { selector: result.contractId, materializeConflict: true },
    { kind: "returned", value: result }, { ...RECEIPT_CONTEXT, recoveryCoordinates: { cwd: "/repo" } });
  assert.deepEqual(text.split("\n"), [
    `deliver conflict handoff  ${result.contractId}`, `  workspace  ${result.worktreePath}`,
    `  target head  ${result.targetHead.slice(0, 7)}`, "  delivery  none", "  conflict  a.txt",
    "  conflict  b.txt", `  handoff base  ${result.handoffBase.slice(0, 7)}`,
    "  available  deliver with includeDirty",
  ]);
  assert.equal(JSON.parse(JSON.stringify(result)).handoffBase, result.handoffBase);
});

test("native history retains diagnostics beneath a bounded command row", () => {
  const diagnostic = "hook failed; retained diagnostic words; log /work/recovery/log.txt";
  const row = completedTool(1, "bash", { kind: "run", command: `bash -lc 'npm test ${"long-file ".repeat(30)}'` },
    { status: "error", exitCode: 7, message: diagnostic });
  const status = statusOf("aku/worker/aaaa0001", "running", openRows([row]));
  const text = nativeHistoryText({ kind: "akuma", akumaId: status.id, events: [compactTimelineItem(row)] }, {});
  assert.match(text, /  ! #1  \$ npm test [^…\n]+… — exit 7\n/u);
  assert.equal(text.split("\n").at(-1), `       │      ${diagnostic}`);
  const short = completedTool(2, "bash", { kind: "run", command: "npm test" }, { status: "error", message: "hook failed" });
  const textShort = nativeHistoryText({ kind: "akuma", akumaId: status.id, events: [compactTimelineItem(short)] }, {});
  assert.equal(textShort.split("hook failed").length - 1, 1, "a complete inline diagnostic is not repeated");
});

test("generic tool rows compact observed arguments while distinguishing missing and empty values", () => {
  assert.deepEqual(genericLines([
    [1, "future_tool", preview({ alpha: 1, beta: "x", gamma: { delta: [true, null] } })],
    [2, "silent"],
    [3, "silent", preview({})],
    [4, "silent", preview({ code: "" })],
    [5, "silent", preview({ text: "   " })],
    [6, "future_tool", { json: '{"alpha":1,"beta":"long', truncated: true }],
    [7, "square/perceive", preview({ location: "public.square", as: "rail", __meantime__: "auto" })],
    [8, "notesoup/history_list", preview({ kinds: ["tool", "said"], limit: 10, reverse: false })],
    [9, "square/express", preview({ location: "public.square", as: "rail", body: "hello" })],
  ]), [
    'future_tool alpha=1 beta=x gamma={"delta":[true,null]}',
    "silent",
    "silent {}",
    'silent code=""',
    'silent text=" "',
    "future_tool alpha=1 beta=long…",
    "square/perceive location=public.square as=rail",
    "notesoup/history_list kinds=[tool,said] limit=10 reverse=false",
    "square/express body=hello location=public.square as=rail",
  ]);
});

test("code tool previews decode complete and partial JSON in current work and history", () => {
  const code = 'const value = "quoted";\ntext(value);';
  const input = preview({ code });
  const row = startedTool(2, "codemode", { kind: "other", input });
  const view = observation(statusOf("aku/worker/aaaa0001", "running", openRows([row])));
  assert.equal(view.activity, 'codemode const value = "quoted"; text(value);');
  assert.deepEqual(genericLines([
    [2, "codemode", input],
    [3, "codemode", { json: input.json.slice(0, -2) + "\\", truncated: true }],
  ]), [
    'codemode const value = "quoted"; text(value);',
    'codemode const value = "quoted"; text(value);…',
  ]);
});

test("tool previews unwrap a single primary payload, including a cut escaped string, not other business arguments", () => {
  for (const key of ["code", "prompt", "body", "text", "command", "query"]) {
    const payload = { [key]: "hello\nworld" };
    const wrapped = preview({ __meantime__: "auto", ...payload });
    assert.deepEqual(genericLines([
      [1, "tool", preview(payload)], [2, "tool", wrapped],
      [3, "tool", { json: wrapped.json.slice(0, -2) + "\\u00", truncated: true }],
    ]), ["tool hello world", "tool hello world", "tool hello world…"]);
  }
  const multi = preview({ code: "a", path: "b" });
  assert.deepEqual(genericLines([[1, "tool", multi]]), ["tool code=a path=b"]);
});

test("shell setup is skipped in compact work but exact history keeps the whole command", () => {
  const command = '\r\n  # setup\r\nset -eu\ncd /tmp\nA=one\nexport B="two words"\ncd src && npm test\necho after';
  const row = startedTool(2, "bash", { kind: "run", command });
  assert.equal(compactTimelineItem(row).text, "$ npm test echo after");
  assert.equal(summarizeFrontier(openRows([row]), 1).activity, "run $ cd src && npm test");
  const akumaId = parseAkumaId("aku/worker/abcd1234").id;
  assert.equal(nativeHistoryText({ kind: "akuma-activity", akumaId, row }, {}),
    'run $ # setup set -eu cd /tmp A=one export B="two words" cd src && npm test echo after');
  assert.equal(compactTimelineItem(startedTool(3, "bash", { kind: "run", command: "set -e\ncd /tmp" })).text, "$ set -e cd /tmp");
});

test("compact shell headlines unwrap launchers, skip only leading setup and keep the script", () => {
  const headline = (command: string) => compactTimelineItem(startedTool(2, "bash", { kind: "run", command })).text;
  assert.equal(headline('export A=1 B="two words" C=$D\nactual_cmd'), "$ actual_cmd");
  assert.equal(headline("A=1 B='two words' C=$D\nls -lt sweep pair cords | head -63"), "$ ls -lt sweep pair cords | head -63");
  assert.equal(headline(`/bin/zsh -lc 'source "a;b"; cd "foo && bar" && export A=1; check && echo ok'`), "$ check && echo ok");
  assert.equal(headline(`bash -c 'set +x; . env; cd src && grep '"'"'a;b'"'"' index.ts'`), "$ grep 'a;b' index.ts");
  assert.equal(headline(String.raw`/usr/local/bin/bash -lc "source \"a;b\"; cd /tmp && echo \"x && y\""`), '$ echo "x && y"');
  assert.equal(headline(`sh -ec 'export KEY="a;b && c"; cd work && npm test`), "$ npm test");
  assert.equal(headline(`sh -c "# setup; ignored && skipped\nset -eu; . env; actual`), "$ actual");
  assert.equal(headline("export A=1 # ignore; setup\ncd src && echo ok"), "$ echo ok");
  for (const command of ["VAR=1 npm test", "A=1 || next", "A=1 | next", "cd dir || exit; next"]) assert.equal(headline(command), `$ ${command}`);
});

test("compact shell headlines decode Codex's adjacent quoted fragments as one script", () => {
  const first = String.raw`/bin/zsh -lc 'source /env.sh; cd "$A"; sed -n '"'34p' rim/REPORT.md; grep -n 'angle\\|°' ARC10.md; date"`;
  const second = `/bin/zsh -lc 'source /env.sh; sed -n '"'39,54p;72,"'$p'"' ARC10.md"`;
  assert.equal(compactTimelineItem(startedTool(2, "bash", { kind: "run", command: first })).text,
    String.raw`$ sed -n '34p' rim/REPORT.md; grep -n 'angle\|°' ARC10.md; date`);
  assert.equal(compactTimelineItem(startedTool(3, "bash", { kind: "run", command: second })).text,
    "$ sed -n '39,54p;72,$p' ARC10.md");
});

test("compact argument budgets count whole graphemes and leave file coordinates intact", () => {
  const payload = "👩‍💻".repeat(81);
  const clipped = `${"👩‍💻".repeat(80)}…`;
  const path = "/long/path/".repeat(12);
  assert.equal(compactTimelineItem(startedTool(2, "bash", { kind: "run", command: payload })).text, `$ ${clipped}`);
  assert.equal(compactTimelineItem(startedTool(3, "grep", { kind: "search", query: payload, path })).text, `search ${clipped} · ${path}`);
  assert.deepEqual(genericLines([[4, "future_tool", preview({ prompt: payload })]]), [`future_tool ${clipped}`]);
});

test("thoughts fold heading lists, mixed prose and ordinary sentences into one line", () => {
  const think = (text: string) => compactTimelineItem({ kind: "thought", sequence: 2, turnSequence: 1, at: AKUMA_ACTIVITY_AT, text }).text;
  assert.equal(think(" **A**\n\n **B** "), "A / B");
  assert.equal(think("**Plan**\n\nLook at\n the tests."), "Plan — Look at the tests.");
  assert.equal(think("Look at\n the tests."), "Look at the tests.");
});

test("generic tool rows keep failure diagnostics beside argument previews", () => {
  const events = [
    completedTool(
      1,
      "future_tool",
      { kind: "other", input: preview({ alpha: 1 }) },
      { status: "error", message: "refused" },
    ),
    completedTool(2, "future_tool", { kind: "other", input: preview({}) }, { status: "error", exitCode: 7 }),
  ];
  const text = nativeHistoryText({ kind: "akuma", akumaId: parseAkumaId("aku/worker/abcd1234").id, events: events.map(compactTimelineItem) }, {});
  for (const [pattern, message] of [
    [/! #1  future_tool alpha=1 — error\n       │      refused$/mu, "argument, failure and cause remain distinct"],
    [/! #2  future_tool \{\} — exit 7$/mu, "an empty argument object never swallows failure evidence"],
  ] as const)
    assert.match(text, pattern, message);
  assert.doesNotMatch(text, / — ok/u);
  const legacy = nativeHistoryText({ kind: "akuma", akumaId: parseAkumaId("aku/worker/abcd1234").id,
    events: [compactTimelineItem(completedTool(1, "mystery", { kind: "other" }, { status: "error", message: "refused" }))],
  }, {});
  assert.match(legacy, /! #1  mystery — error\n       │      refused$/mu);
  assert.equal((legacy.match(/refused/gu) ?? []).length, 1, "a name-only failure states its diagnostic once");
});

test("long read paths and read ranges sit outside the text preview budget", () => {
  const path = `/work/${"source/".repeat(30)}nested.ts`;
  const row = completedTool(1, "read", { kind: "read", path, offset: 7, limit: 4 });
  const page = { kind: "akuma" as const, akumaId: parseAkumaId("aku/worker/abcd1234").id, events: [compactTimelineItem(row)] };
  assert.ok(nativeHistoryText(page, {}).endsWith(`  · #1  read ${path} · L7-10`));
  assert.equal(compactTimelineItem(completedTool(2, "edit", { kind: "fileChange", changes: [{ op: "update", path }] })).text, `edit ${path}`);
  assert.equal(compactTimelineItem(completedTool(3, "write", { kind: "fileChange", changes: [
    { op: "add", path, diffstat: { added: 2, removed: 0 } },
  ] })).text, `write ${path} · +2 -0`);
  assert.equal(compactTimelineItem(completedTool(4, "grep", { kind: "search", query: "foo", path })).text, `search foo · ${path}`);
});

test("status keeps retained activity ID while World omits internal event sequence prefixes", () => {
  const id = "aku/worker/aabb0009";
  const path = `/work/${"source/".repeat(30)}nested.ts`;
  const sequence = 123456789;
  const rows = openRows([startedTool(sequence, "read", { kind: "read", path, offset: 7, limit: 4 })]);
  const view = observation(statusOf(id, "running", rows));
  const report = akumaWorldReport([activityAkumaRow(id, "running", rows)]);
  const summary = `read ${path} · L7-10`;
  const statusLine = `  ? #${sequence}  ${summary}`;
  for (const columns of [12, 120]) {
    const context = { columns, color: false };
    assert.equal(snapshotText(view, context).split("\n").filter((row) => row.endsWith(statusLine)).length, 1);
    assert.equal(renderKanshiText(report, context).split("\n").filter((row) => row === `     ${summary}`).length, 1);
  }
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
  } finally {
    holder.release();
  }
});

test("settings CLI scope coordinates containing controls round-trip to the actual file", { skip: process.platform === "win32" }, async (t) => {
  const root = temporaryDirectory(t, "keiyaku-settings-path-");
  const cwd = join(root, 'project\t\u001b"\\\u200d');
  const home = join(root, "home with space");
  mkdirSync(join(cwd, ".keiyaku"), { recursive: true });
  mkdirSync(home);
  execFileSync("git", ["init", "--quiet", cwd]);
  const projectPath = join(cwd, ".keiyaku", "settings.json");
  const userPath = join(home, "settings.json");
  writeFileSync(projectPath, "{}");
  writeFileSync(userPath, "{}");
  const runtime = { cwd, environment: { HOME: home, USERPROFILE: home, KEIYAKU_HOME: home } };
  const argv = ["-C", cwd, "settings"];
  const json = await cliJson<Pick<Settings, "scopes">>(argv, runtime);
  const text = await runCli(argv, runtime);
  assert.equal(json.exit, 0, json.stderr);
  assert.equal(text.exit, 0, text.stderr);
  const projectLead = "  project  read  ";
  const line = text.stdout.split("\n").find((row) => row.startsWith(projectLead));
  assert.ok(line);
  assert.doesNotMatch(line, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  assert.equal(JSON.parse(line.slice(projectLead.length)), realpathSync.native(projectPath));
  assert.equal(json.value.scopes.project.path, realpathSync.native(projectPath));
  assert.ok(text.stdout.split("\n").includes(`  user  read  ${realpathSync.native(userPath)}`));
});

test("failed sections preserve each owner diagnostic", () => {
  const text = renderKanshiText(
    {
      kind: "world",
      observedAt: "2026-08-12T00:00:00.000Z",
      contracts: { kind: "failed", diagnostic: "contract read failed" },
      debts: { kind: "failed", diagnostic: "debt read failed", coordinate: "/work/debts" },
      akumas: { kind: "failed", diagnostic: "akuma read failed" },
    },
    { columns: 120, color: false },
  );
  assert.match(text, /CONTRACTS \/\/ unavailable\n! contract read failed/u);
  assert.match(text, /DEBTS \/\/ unavailable\n! \/work\/debts · debt read failed/u);
  assert.match(text, /AKUMA \/\/ unavailable\n! akuma read failed/u);
});

test("a selected Contract renders its explicit held Debt and unavailable association", () => {
  const report = contractReport(contractDetail({ debt: "debt/held-work" }));
  assert.match(renderKanshiText(report, { columns: 120, color: false }), /holder  debt\/held-work/u);
  const failed = contractReport(contractDetail({ warnings: ["holder association unavailable: Holder read failed"] }));
  assert.match(renderKanshiText(failed, { columns: 120, color: false }), /holder association unavailable: Holder read failed/u);
});

test("verify and review integration conflicts emit the materialize-conflict recovery call", () => {
  const contract = contractId("kei/conflicted-gate");
  const head = snapshotId("c".repeat(40));
  const recovery = "  available  deliver with materializeConflict and includeDirty";
  const verifyRefused = renderVerb(
    "verify",
    { selector: contract },
    {
      kind: "returned",
      value: { kind: "refused", contractId: contract, reason: { kind: "integration-conflict", targetHead: head, conflictPaths: ["a.ts"] } },
    },
    RECEIPT_CONTEXT,
  );
  assert.ok(verifyRefused.endsWith(recovery));

  const reviewConflict = acceptedReceipt("review", {
    contractId: contract,
    verdict: "satisfied",
    subject: dependencyKeySet([]),
    placement: { placed: false, reason: "integration-conflict", diagnostic: "a.ts" },
  });
  const reviewed = renderVerb(
    "review",
    { selector: contract, verdict: "satisfied", summary: "ok" },
    { kind: "returned", value: reviewConflict },
    RECEIPT_CONTEXT,
  );
  assert.ok(reviewed.endsWith(recovery));
});

test("not-based-on-target names git.requireBranchesToBeUpToDate on refusal and placement stops", () => {
  const contract = contractId("kei/up-to-date-policy");
  const head = snapshotId("d".repeat(40));
  const refused = renderVerb(
    "deliver",
    { selector: contract },
    { kind: "returned", value: { kind: "refused", contractId: contract, reason: { kind: "not-based-on-target", targetHead: head } } },
    RECEIPT_CONTEXT,
  );
  assert.match(refused, /^  reason  not based on target \(git\.requireBranchesToBeUpToDate\)$/mu);

  const placementStop = acceptedReceipt("review", {
    contractId: contract,
    verdict: "satisfied",
    subject: dependencyKeySet([]),
    placement: { placed: false, reason: "not-based-on-target" },
  });
  const stopped = renderVerb(
    "review",
    { selector: contract, verdict: "satisfied", summary: "ok" },
    { kind: "returned", value: placementStop },
    RECEIPT_CONTEXT,
  );
  assert.match(stopped, /^  not placed · not based on target \(git\.requireBranchesToBeUpToDate\)$/mu);
});

test("leaf help surfaces recognized settings and clean-movement discoverability", () => {
  const settingsHelp = renderContractHelp("settings");
  assert.match(settingsHelp, /verification\.mode/u);
  assert.match(settingsHelp, /\bplugins\b/u);
  assert.match(renderContractHelp("deliver"), /clean target movement reintegrates automatically/u);
  assert.match(renderContractHelp("review"), /keeps its review across rebase or clean target movement/u);
  assert.match(renderAkumaHelp("surveil"), /tell subscribe you automatically across turns/u);
});
