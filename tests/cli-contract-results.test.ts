import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { contractId, changeId, gate, requirementId, snapshotId } from "../src/core/facts/types.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { dependencyKeySet } from "../src/core/subject.js";
import { Keis, KeiyakuError, Repo, type DeliverOutcome } from "../src/index.js";
import type { RequirementProblem } from "../src/protocol/result-leaves.js";
import type { SpawnResult } from "../src/library/akuma-creation.js";
import { classifyVerb, type VerbOutput } from "../src/library/keiyaku-verbs.js";
import { InvocationAccumulator } from "../src/library/invocation.js";
import { modelToolOutput } from "../src/library/model-tools.js";
import { failureReceipt, finishInvocation } from "../src/library/outcome.js";
import { renderCallText } from "../src/cli/render/akuma.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import type { RegionOverlap } from "../src/library/region.js";
import type { WorldRoot } from "../src/world.js";
import { acceptedReceipt, runCli } from "./support/cli-fixtures.js";
import { commitCandidateFiles } from "./support/git.js";
import { accepted, document, managedCandidate, repositoryWithMain } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";

const id = contractId("kei/compact-cli");
const context = { columns: 120, color: false };
const delivery = { contractId: id, candidate: snapshotId("a".repeat(40)), integration: snapshotId("b".repeat(40)), contentId: changeId("c".repeat(40)) };
const movement = { placed: true, before: snapshotId("d".repeat(40)), after: delivery.integration, target: "refs/heads/main" } as const;
const waitingReview: RequirementProblem = { gate: gate("reviewed"), requirement: requirementId("gate:reviewed"), state: "missing" };

function deliveryText(fields: Partial<Extract<DeliverOutcome, { kind: "accepted" }>> = {}): string {
  return renderVerb(
    "deliver",
    { selector: id },
    { kind: "returned", value: acceptedReceipt("deliver", { ...delivery, ...fields }) },
    { ...context, recoveryCoordinates: { cwd: "/repo" } },
  );
}



test("Contract wait renders change, acceptance, waiting, unavailable and missing distinctly", () => {
  const memberText = (member: VerbOutput<"wait">["members"][number]) =>
    renderVerb("wait", { selectors: [id] }, { kind: "returned", value: { kind: "wait", members: [member] } }, context);
  for (const state of ["changed", "accepted", "abandoned", "unavailable", "missing"] as const) {
    assert.ok(memberText({ contract: id, state }).endsWith(`${id}  ${state}`));
  }
  const summary = { contract: id, title: "Long Contract title", gates: [{ gate: gate("reviewed"), current: "missing" }] } as const;
  assert.equal(memberText({ ...summary, state: "waiting" }).split("\n").at(-1), `\u29d7 ${id}  waiting \u00b7 review missing`);
  assert.match(memberText({ ...summary, state: "changed" }), /changed \u00b7 Long Contract title\n  review missing$/u);
});

test("bind and reconcile expose completed create hooks in receipts", async () => {
  const kei = Keis.of(await Repo.at(repositoryWithMain().path)).kei(id);
  const path = "/tmp/worktree";
  const hooks = ["prepare", "finish"];
  const bind = { kind: "returned", value: acceptedReceipt("bind", { contractId: id, kei, worktreePath: path, createHooks: hooks }) } as const;
  assert.ok(renderVerb("bind", { terms: "" }, bind, context).includes(`  worktree  ${path}\n  create hooks  prepare, finish`));
  const reconcile = { kind: "returned", value: { kind: "contract", contractId: id, effects: [{ kind: "worktree-hooks", phase: "create", path, hooks }] } } as const;
  assert.match(renderVerb("reconcile", { selector: id, retryHooks: true }, reconcile, context), /\n  create hooks  prepare, finish/u);
});

test("call receipts keep alias displacement, contract context, and detached failure evidence", () => {
  const world = "D:\\dev\\repo with $tag\\it's" as WorldRoot;
  const akuma = parseAkumaId("aku/worker/1234abcd").id;
  const previous = parseAkumaId("aku/worker/0000beef").id;
  const spawned: SpawnResult = {
    kind: "spawned",
    akumaId: akuma,
    cwd: world,
    alias: parseAkumaAlias("@sapling"),
    previousAkumaId: previous,
    contract: id,
  };
  assert.equal(
    renderCallText(spawned, { showCwd: true }),
    [`\u2713 spawned ${akuma} (@sapling)`, `  ${id}`, `  ${world}`, `  alias moved \u00b7 previous ${previous}`].join(
      "\n",
    ),
  );
  const failed: SpawnResult = {
    kind: "failed",
    akumaId: akuma,
    cwd: world,
    tellId: "tell/msys",
    undelivered: true,
    errors: ["tell failed (infrastructure): window lost"],
  };
  assert.equal(
    renderCallText(failed, { showCwd: true }),
    [
      `! born (spawn failed) ${akuma}`,
      `  ${world}`,
      "  input undelivered",
      "  ! tell failed (infrastructure): window lost",
    ].join("\n"),
  );
});

test("delivery preserves admission across unmet gates and retry placement", () => {
  const cases = [
    {
      placement: {
        placed: false,
        reason: "gates-unsatisfied",
        unmet: [
          {
            gate: gate("verified"),
            requirement: requirementId("check-one"),
            index: 1,
            state: "unsatisfied",
            summary: "build failed",
          },
          waitingReview,
        ],
      },
      headline: /^\u2713 delivered +kei\/compact-cli \(aaaaaaa -> bbbbbbb\)$/mu,
      detail:
        /not placed \u00b7 verification #1 failed \u00b7 awaiting review\n +verification #1 summary\n +build failed$/u,
    },
    {
      placement: { placed: false, reason: "retry", diagnostic: "unable to create lock" },
      headline: /^\? deliver retry +kei\/compact-cli$/mu,
      detail: /admitted +deliver\n +not placed \u00b7 retry\n +diagnostic\n +unable to create lock$/u,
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
      unlockedDebts: [{ id: "debt/follow-up", title: "Follow-up", priority: 1 }],
      stopped: [
        { contractId: child, reason: "integration-conflict" },
        {
          contractId: gated,
          reason: "gates-unsatisfied",
          unmet: [
            waitingReview,
            {
              gate: gate("audit"),
              requirement: requirementId("gate:audit"),
              state: "applicability-pending",
              priorVerdict: "satisfied",
            },
          ],
        },
      ],
    },
  });
  assert.match(
    text,
    /placed -> main[^\n]*\n +dependent +kei\/conflicted-child\n +not placed \u00b7 integration conflict/u,
  );
  assert.match(text, /Automatically placed\n +\u2713 kei\/landed-child\n\n +Unblocked/u);
  assert.match(
    text,
    /kei\/gated-child \u00b7 awaiting review \u00b7 audit applicability pending \(recorded satisfied\)/u,
  );
  assert.match(text, /\u25cb kei\/untendered-child \u00b7 undelivered\n    \u25cb debt\/follow-up \u00b7 P1 \u2014 Follow-up/u);
  assert.doesNotMatch(text, /^ +available +/mu, "child evidence does not offer a fresh parent tender");
});

test("a Debt-only continuation renders an unblocked row with a terminal-safe title", () => {
  const text = deliveryText({
    placement: movement,
    continuation: { unlockedDebts: [{ id: "debt/follow-up", title: "Follow\nup", priority: 0 }] },
  });
  assert.match(text, /  Unblocked\n    \u25cb debt\/follow-up \u00b7 P0 \u2014 Follow up/u);
  assert.doesNotMatch(text, /Automatically placed/u);
});

test("review exits successfully when its placed candidate conflicts with a dependent", async () => {
  const repository = repositoryWithMain({ files: { "delivered.txt": "base\n" } });
  const upstream = await managedCandidate(repository, ["reviewed"]);
  accepted(await upstream.contract.deliver());
  const contracts = Keis.of(await Repo.at(repository.path));
  const dependent = accepted(await contracts.bind({
    terms: document(), target: "main", after: [upstream.id], gates: [],
  }));
  commitCandidateFiles(repository, dependent.worktreePath!, { "delivered.txt": "dependent\n" });
  accepted(await dependent.kei.deliver());

  const receipt = await runCli([
    "-C", repository.path, "review", upstream.id, "--satisfied", "--summary", "Upstream ready",
  ]);
  assert.equal(receipt.exit, 0, receipt.stdout);
  assert.match(receipt.stdout, /\u2713 reviewed/u);
  assert.match(receipt.stdout, /placed -> main/u);
  assert.ok(receipt.stdout.includes(`  dependent  ${dependent.contractId}\n  not placed \u00b7 integration conflict\n  diagnostic\n  delivered.txt`));
});

test("a satisfied review retains its admission and diagnostic when placement fails", () => {
  const text = renderVerb(
    "review",
    { selector: id, verdict: "satisfied", summary: "reviewed the diff" },
    {
      kind: "returned",
      value: acceptedReceipt("review", {
        contractId: id,
        verdict: "satisfied",
        subject: dependencyKeySet([]),
        placement: { placed: false, reason: "failed", diagnostic: "fatal: could not read remote repository" },
      }),
    },
    context,
  );
  assert.deepEqual(text.split("\n"), [
    "\u00d7 review failed  kei/compact-cli \u00b7 satisfied",
    "  admitted  review",
    "  not placed \u00b7 failed",
    "  diagnostic",
    "  fatal: could not read remote repository",
  ]);
});

test("delivery preview shows target lag without inventing absent check evidence", () => {
  const text = renderVerb(
    "deliver",
    { selector: id, dryRun: true },
    {
      kind: "returned",
      value: acceptedReceipt("deliver-preview", {
        ...delivery,
        scope: { filesChanged: 1 },
        target: { kind: "placeable", ref: movement.target, head: movement.before, behind: 3 },
      }),
    },
    context,
  );
  assert.deepEqual(
    text.split("\n").map((line) => line.trim().replace(/ +/gu, " ")),
    [
      "deliver (dry-run) accepted kei/compact-cli",
      "scope 1 file changed",
      "target placeable \u00b7 main \u00b7 ddddddd \u00b7 behind 3",
    ],
  );
});

test("conflict handoff retains the workspace, exact paths and recoverable base", () => {
  const handoff: Extract<DeliverOutcome, { kind: "handoff" }> = {
    kind: "handoff",
    contractId: id,
    targetHead: movement.before,
    conflictPaths: ["a.txt", "b.txt"],
    worktreePath: "/repo/.keiyaku/wt/x",
    handoffBase: delivery.candidate,
  };
  const text = renderVerb(
    "deliver",
    { selector: id, materializeConflict: true },
    { kind: "returned", value: handoff },
    { ...context, recoveryCoordinates: { cwd: "/repo" } },
  );
  assert.deepEqual(text.split("\n"), [
    `deliver conflict handoff  ${id}`,
    `  workspace  ${handoff.worktreePath}`,
    "  target head  ddddddd",
    "  delivery  none",
    "  conflict  a.txt",
    "  conflict  b.txt",
    "  handoff base  aaaaaaa",
    "  available  deliver with includeDirty",
  ]);
});

test("recovery hints preserve the operation, options and native refusal", () => {
  const dirty = { kind: "dirty-workspace" } as const;
  const verify = renderVerb(
    "verify",
    { selector: id },
    { kind: "returned", value: { kind: "refused", contractId: id, reason: dirty } },
    context,
  );
  const preview = renderVerb(
    "deliver",
    { selector: id, dryRun: true },
    { kind: "returned", value: { kind: "blocked", contractId: id, reason: dirty } },
    context,
  );
  const conflict = renderVerb(
    "verify",
    { selector: id },
    {
      kind: "returned",
      value: {
        kind: "refused",
        contractId: id,
        reason: { kind: "integration-conflict", targetHead: movement.before, conflictPaths: ["a.ts"] },
      },
    },
    context,
  );
  const outdated = deliveryText({ placement: { placed: false, reason: "not-based-on-target" } });
  for (const [text, ending] of [
    [verify, "available  verify with includeDirty"],
    [preview, "available  deliver with dryRun and includeDirty"],
    [conflict, "available  deliver with materializeConflict and includeDirty"],
    [outdated, "not placed \u00b7 not based on target (git.requireBranchesToBeUpToDate)"],
  ] as const)
    assert.ok(text.endsWith(ending), text);
});

test("short Git display disambiguates colliding candidate and integration coordinates", () => {
  const candidate = snapshotId(`aaaaaaa0${"0".repeat(32)}`);
  const integration = snapshotId(`aaaaaaa1${"0".repeat(32)}`);
  const text = deliveryText({ candidate, integration, placement: { ...movement, before: candidate, after: integration, diff: " file.txt | 1 +" } });
  assert.match(text, /^\u2713 delivered +kei\/compact-cli \(aaaaaaa0 -> aaaaaaa1\)$/mu);
  assert.match(text, /^ +placed -> main \(aaaaaaa0\.\.aaaaaaa1\)\n +file\.txt \| 1 \+/mu);
});

test("CLI bind receipt keeps native hook diagnostics through their recovery text", async (t) => {
  const repo = repositoryWithMain();
  const home = temporaryDirectory(t, "keiyaku-hook-receipt-home-");
  const diagnostic = `${"upstream output\n".repeat(100)}  inspect the recovery log: /retained/hook.log`;
  mkdirSync(join(repo.path, ".keiyaku"), { recursive: true });
  writeFileSync(
    join(repo.path, ".keiyaku", "settings.json"),
    JSON.stringify({
      worktree: {
        create: [
          {
            name: "prepare",
            timeoutMs: 5000,
            argv: [process.execPath, "-e", `process.stderr.write(${JSON.stringify(diagnostic)}); process.exitCode = 9`],
          },
        ],
      },
    }),
  );
  const receipt = await runCli(["-C", repo.path, "bind", "-"], {
    cwd: repo.path,
    environment: { HOME: home, USERPROFILE: home, KEIYAKU_HOME: home },
    readStdin: async () => document(),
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
    contractId: id,
    snapshot: delivery.integration,
    verdict: "incomplete",
    checks: [
      {
        status: "stopped",
        index: 1,
        requirement: "check-one",
        stop: { kind: "environment-hook-failure", name, diagnostic: "exit 17" },
      },
    ],
  });
  const text = renderVerb("verify", { selector: id }, { kind: "returned", value }, context);
  const encoded = /^  name  (.+)$/mu.exec(text)?.[1];
  assert.ok(encoded);
  assert.equal(JSON.parse(encoded), name);
  assert.doesNotMatch(text, /\u001b/u);
  assert.match(text, /exit 17/u);
});

test("failed delivery keeps independent admitted work, placed movement and dependent stop", () => {
  const value: VerbOutput<"deliver"> = {
    kind: "accepted", ...delivery, placement: movement,
    continuation: { stopped: [{ contractId: contractId("kei/dependent"), reason: "failed", diagnostic: "dependent Git failed" }] },
    warnings: ["target-checkout-retained: /tmp/target: refs/heads/main: checkout cannot follow"],
  };
  const result = finishInvocation(new InvocationAccumulator().snapshot(), value);
  const text = renderVerb("deliver", { selector: id }, { kind: "returned", value: result }, context);
  assert.equal(text.split("\n")[0], `\u00d7 deliver failed  ${id}`);
  assert.ok(text.includes("  admitted  deliver"));
  assert.ok(text.includes("  placed -> main (ddddddd..bbbbbbb)"));
  assert.match(text, /dependent  kei\/dependent\n  not placed \u00b7 failed\n  diagnostic\n  dependent Git failed/u);
  assert.equal(text.split("dependent Git failed").length, 2);
  assert.ok(text.includes("checkout cannot follow"));
  const json = JSON.parse(JSON.stringify(result));
  assert.equal(json.placement.placed, true);
  assert.deepEqual(json.errors, ["kei/dependent: failed: dependent Git failed"]);
});

test("exceptional receipts keep native refusal and movement evidence together", () => {
  const child = contractId("kei/placed-child");
  const blocked = contractId("kei/blocked-child");
  const accumulator = new InvocationAccumulator();
  accumulator.recordCompletion(child, { after: snapshotId("b".repeat(40)) });
  accumulator.recordCandidate(blocked, {
    placed: false,
    reason: "gates-unsatisfied",
    unmet: [{ gate: gate("reviewed"), requirement: requirementId("gate:reviewed"), state: "missing" }],
  });
  let caught: KeiyakuError | undefined;
  assert.throws(
    () =>
      finishInvocation(accumulator.snapshot(), {
        contract: id,
        error: new KeiyakuError("internal", "downstream observation stopped", {
          cause: new Error("native cause"),
          outcome: { kind: "contract", contractId: id, admitted: [{ kind: "claimed", contractId: child }] },
        }),
      }),
    (error: unknown) => {
      assert.ok(error instanceof KeiyakuError);
      caught = error;
      return true;
    },
  );
  assert.ok(caught);
  const failure = failureReceipt(caught, "deliver");
  assert.equal(failure.disposition, "failed");
  assert.ok(failure.outcome?.kind === "contract");
  assert.equal(failure.outcome.continuation?.stopped?.[0]?.reason, "gates-unsatisfied");
  const text = renderVerb("deliver", { selector: id }, { kind: "threw", error: caught }, context);
  assert.match(text, /downstream observation stopped[\s\S]*native cause/u);
  assert.ok(text.includes(`Automatically placed\n    \u2713 ${child}\n      placed (bbbbbbb)`));
  assert.ok(text.includes(`Unblocked\n    \u29d7 ${blocked} \u00b7 awaiting review`));
});

test("stop-only verification preserves the distinction between retry and failure", () => {
  for (const [reason, disposition] of [["retry", "retryable"], ["execution-stopped", "failed"]] as const) {
    const value = {
      kind: "accepted", contractId: id, snapshot: snapshotId("a".repeat(40)), verdict: "unsatisfied",
      checks: [{ index: 1, requirement: "check", status: "unsatisfied", admission: "admitted", summary: "check failed" }],
      continuation: { stopped: [{ contractId: contractId("kei/child"), reason, diagnostic: "dependent stopped" }] },
    } as const satisfies VerbOutput<"verify">;
    const result = finishInvocation<VerbOutput<"verify">>(new InvocationAccumulator().snapshot(), value);
    assert.ok(result.kind === "accepted");
    const completion = { kind: "returned", value: result } as const;
    assert.equal(classifyVerb("verify", completion), disposition);
    assert.deepEqual(modelToolOutput("verify", completion, disposition), { isError: true });
    assert.equal(result.retryable, reason === "retry" ? true : undefined);
  }
});

test("recovery snapshots remain copyable and abandon refusal does not echo the supplied reason", () => {
  const snapshot = snapshotId("e".repeat(40));
  const peer = contractId("kei/peer");
  const text = renderVerb(
    "abandon",
    { selector: id },
    {
      kind: "returned",
      value: { kind: "accepted", contractId: id, recoverySnapshots: [{ snapshot }, { snapshot, contractId: peer }] },
    },
    context,
  );
  assert.ok(text.includes(`recovery snapshot  ${snapshot}`));
  assert.ok(text.includes(`${peer} \u00b7 recovery snapshot  ${snapshot}`));
  const refused = renderVerb(
    "abandon",
    { selector: id, reason: "not admitted" },
    { kind: "returned", value: { kind: "refused", contractId: id, reason: { kind: "terminal" } } },
    context,
  );
  assert.doesNotMatch(refused, /not admitted/u);
});

const overlapContext = { ...context, columns: 100 };
async function renderOverlaps(overlaps: readonly RegionOverlap[]): Promise<string> {
  const kei = Keis.of(await Repo.at(repositoryWithMain().path)).kei(id);
  return renderVerb(
    "bind",
    { terms: "" },
    {
      kind: "returned",
      value: acceptedReceipt("bind", {
        contractId: id,
        kei,
        target: "refs/heads/main",
        ...(overlaps.length === 0 ? {} : { overlaps }),
      }),
    },
    overlapContext,
  );
}

test("overlap receipt deduplicates identical declarations in native Contract order", async () => {
  const related = contractId("kei/overlap-render-peer-31ce");
  assert.equal(
    await renderOverlaps([
      {
        contractId: related,
        patterns: [
          { mine: "src/cli/parse.ts", theirs: "src/cli/parse.ts" },
          { mine: "src/cli/parse.ts", theirs: "src/cli/parse.ts" },
          { mine: "src/cli/usage.ts", theirs: "src/cli/usage.ts" },
        ],
      },
      { contractId: contractId("kei/overlap-render-second"), patterns: [{ mine: "tests/**", theirs: "tests/**" }] },
    ]),
    [
      `\u2713 bound  ${id} -> main`,
      `  overlap  ${related} \u00b7 src/cli/parse.ts`,
      `  overlap  ${related} \u00b7 src/cli/usage.ts`,
      "  overlap  kei/overlap-render-second \u00b7 tests/**",
    ].join("\n"),
  );
});

test("overlap receipt distinguishes known absence from unavailable observation", async () => {
  assert.doesNotMatch(await renderOverlaps([]), /\n  overlap  /u);
  const unavailable = renderVerb(
    "amend",
    { selector: id, reason: "Update the region", edits: [{ oldText: "src/a.ts", newText: "src/*.ts" }] },
    {
      kind: "returned",
      value: acceptedReceipt("amend", {
        contractId: id,
        warnings: ["Region overlap unavailable: region observation failed"],
      }),
    },
    overlapContext,
  );
  assert.match(unavailable, /warning\n  Region overlap unavailable: region observation failed/u);
});
