import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Keis, Keiyaku, KeiyakuError, Repo, Settings } from "../src/index.js";
import { classifyVerb } from "../src/library/keiyaku-classify.js";
import { assertWireConformance } from "./support/schema-parity.js";
import { VERIFICATION_REF_NAMESPACE, verificationSnapshotRef } from "../src/git/repository.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { accepted, commitCandidate, document, present, repositoryWithMain } from "./support/library-verbs.js";

const verifyNormalOutcomeSchema = Keiyaku.verbs.verify.normal;

function verificationFences(scripts: readonly string[]): string {
  return scripts.map((script) => `\`\`\`bash timeout=1m\n${script}\n\`\`\``).join("\n\n") + "\n";
}

async function fixture(
  scripts: readonly string[],
  gates = ["reviewed", "verified"],
  mode?: "optimistic" | "strict",
) {
  const repository = repositoryWithMain();
  if (mode !== undefined) {
    mkdirSync(join(repository.path, ".keiyaku"), { recursive: true });
    writeFileSync(join(repository.path, ".keiyaku", "settings.json"), JSON.stringify({ verification: { mode } }));
  }
  const settings =
    mode === undefined
      ? undefined
      : await Settings.load({ cwd: repository.path, home: join(repository.path, ".git", "home") });
  const { kei: contract, worktreePath: worktree } = accepted(
    await Keis.of(await Repo.at(repository.path), settings === undefined ? undefined : { settings }).bind({
      terms: scripts.length === 0 ? document() : `${document()}\n## Verification\n\n${verificationFences(scripts)}`,
      gates,
      target: "refs/heads/main",
    }),
  );
  assert.ok(worktree);
  commitCandidate(repository, worktree);
  return { repository, contract, worktree };
}

function collectGitObjects(repository: ReturnType<typeof repositoryWithMain>): void {
  repository.run(["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"]);
  repository.run(["gc", "--prune=now"]);
}

function pinnedSnapshots(repository: ReturnType<typeof repositoryWithMain>): string[] {
  return repository
    .run(["for-each-ref", "--format=%(objectname)", VERIFICATION_REF_NAMESPACE])
    .trim()
    .split("\n")
    .filter(Boolean);
}

test("admitted snapshots survive GC, repair, and exact delivery until retirement", async () => {
  const { repository, contract, worktree } = await fixture(["true", "grep -qx candidate candidate.txt"]);
  const head = repository.run(["-C", worktree, "rev-parse", "HEAD"]).trim();
  const first = accepted(await contract.verify({ index: 1 }));
  assert.equal(first.checks[0]?.status, "satisfied");
  writeFileSync(join(worktree, "candidate.txt"), "changed\n");
  repository.run(["-C", worktree, "commit", "-aqm", "change the candidate"]);
  const second = accepted(await contract.verify({ index: 2 }));
  assert.equal(second.checks[0]?.status, "unsatisfied");
  assert.notEqual(first.snapshot, second.snapshot);
  const snapshots = [first.snapshot, second.snapshot].sort();
  collectGitObjects(repository);
  assert.deepEqual(pinnedSnapshots(repository).sort(), snapshots);
  for (const snapshot of snapshots) assert.equal(repository.run(["cat-file", "-t", snapshot]).trim(), "commit");

  repository.run(["update-ref", "-d", verificationSnapshotRef(contract.id, first.snapshot)]);
  const before = present(await contract.state());
  await Keis.of(await Repo.at(repository.path)).reconcile({ contract: contract.id });
  assert.deepEqual(pinnedSnapshots(repository).sort(), snapshots);
  assert.deepEqual(present(await contract.state()), before);

  repository.run(["-C", worktree, "reset", "--hard", head]);
  assert.equal(accepted(await contract.deliver()).integration, first.snapshot);
  accepted(await contract.review({ verdict: "satisfied", summary: "Reviewed exact candidate" }));
  const verified = accepted(await contract.verify({ index: 2 }));
  assert.ok(verified.placement?.placed && verified.placement.after === first.snapshot);
  assert.deepEqual(pinnedSnapshots(repository), []);
});

test("Verification checks out the literal integration, not its Git replacement", async () => {
  const { repository, contract } = await fixture(["true", "grep -qx candidate candidate.txt"]);
  const first = accepted(await contract.verify({ index: 1 }));
  const parent = repository.run(["rev-parse", `${first.snapshot}^`]).trim();
  repository.run(["replace", first.snapshot, parent]);
  const second = accepted(await contract.verify({ index: 2 }));
  assert.equal(second.snapshot, first.snapshot);
  assert.equal(second.checks[0]?.status, "satisfied");

  const before = present(await contract.state());
  const looseObject = join(repository.path, ".git", "objects", first.snapshot.slice(0, 2), first.snapshot.slice(2));
  const displaced = `${looseObject}.displaced`;
  try {
    const verified = accepted(await contract.verify({ index: 1 }, {
      observe: (event) => {
        if (event.kind !== "verification" || event.observation.kind !== "phase") return;
        if (event.observation.phase === "cleanup" && event.observation.state === "finished") {
          renameSync(looseObject, displaced);
        }
      },
    }));
    const check = verified.checks[0];
    assert.ok(check?.status === "satisfied" && typeof check.admission !== "string");
    assert.equal(check.admission.kind, "candidate-unavailable", "a replacement cannot prove the recorded commit exists");
    assert.deepEqual(present(await contract.state()), before);
  } finally {
    if (existsSync(displaced)) renameSync(displaced, looseObject);
  }
});

test("each declaration executes in fresh scratch and terminal failure preserves later evidence and scenes", async () => {
  const { contract } = await fixture(["echo created > scratch-only", "test -f scratch-only", "exit 7", "true"]);
  const verified = accepted(await contract.verify());
  assertWireConformance(verifyNormalOutcomeSchema, verified);
  assert.deepEqual(
    verified.checks.map((check) => (check.status)),
    ["satisfied", "unsatisfied", "unsatisfied", "satisfied"],
  );
  assert.equal(present(await contract.state()).attestations.length, 4);
  const scenes = verified.checks.flatMap((check) => (check.retainedPath === undefined ? [] : [check.retainedPath]));
  assert.equal(scenes.length, 2);
  assert.notEqual(scenes[0], scenes[1]);
  assert.ok(scenes.every(existsSync));
  const repeated = accepted(await contract.verify({ index: 2 }));
  assertWireConformance(verifyNormalOutcomeSchema, repeated);
  const replay = repeated.checks[0];
  assert.ok((replay !== undefined && replay.status !== "stopped") && replay.admission === "reused");
  assert.equal(present(await contract.state()).attestations.length, 4);
  assert.ok(existsSync(scenes[1]!));
  await contract.abandon();
  assert.ok(scenes.every((scene) => !existsSync(scene)));
});

test("a later setup stop preserves an earlier red admission and outranks its verdict", async () => {
  const { repository, contract, worktree } = await fixture(["exit 7", "true", "true"]);
  const marker = join(repository.path, ".git", "setup-once");
  mkdirSync(join(worktree, ".keiyaku"), { recursive: true });
  writeFileSync(
    join(worktree, ".keiyaku", "settings.json"),
    JSON.stringify({
      worktree: {
        create: [
          {
            name: "prepare-once",
            argv: [
              process.execPath,
              "-e",
              `const fs=require('node:fs'); const path=${JSON.stringify(marker)}; if(fs.existsSync(path)) process.exit(9); fs.writeFileSync(path,'prepared');`,
            ],
            timeoutMs: 5_000,
          },
        ],
      },
    }),
  );
  repository.run(["-C", worktree, "add", ".keiyaku/settings.json"]);
  repository.run(["-C", worktree, "commit", "--quiet", "-m", "setup stops after the first declaration"]);
  const result = accepted(await contract.verify());
  assert.equal(result.checks.length, 2);
  const [red, stopped] = result.checks;
  assert.ok((red !== undefined && red.status !== "stopped") && red.status === "unsatisfied");
  assert.equal(red.admission, "admitted");
  assert.ok(stopped?.status === "stopped" && stopped.stop.kind === "environment-hook-failure");
  assert.equal(stopped.stop.name, "prepare-once");
  assert.equal(stopped.index, 2);
  assert.ok(result.checks.every((check) => check.retainedPath !== undefined && existsSync(check.retainedPath)));
  const testimony = present(await contract.state()).attestations;
  assert.deepEqual(testimony.map(({ data }) => data.requirement), [red.requirement]);
  assert.equal(classifyVerb("verify", { kind: "returned", value: result }), "failed");
  assertWireConformance(verifyNormalOutcomeSchema, result, false);
  accepted(await contract.abandon());
});

for (const mode of ["strict", "optimistic"] as const) {
  test(`${mode} Verification after clean target movement`, async () => {
    const { repository, contract } = await fixture(["test -f candidate.txt", "true"], undefined, mode);
    accepted(await contract.deliver());
    const original = accepted(await contract.verify());
    const testimony = present(await contract.state()).attestations;
    writeFileSync(join(repository.path, "target-only.txt"), "moved\n");
    repository.run(["add", "target-only.txt"]);
    repository.run(["commit", "--quiet", "-m", "advance target"]);

    const preview = await contract.previewDelivery();
    assert.ok(preview.kind === "ready");
    assert.notEqual(preview.integration, original.snapshot);
    const reviewed = accepted(await contract.review({ verdict: "satisfied", summary: "Reviewed unchanged patch" }));
    const evidence = present(await contract.state()).attestations.filter(({ data }) => data.gate === "verified");
    assert.deepEqual(evidence, testimony, "preview and review never run Verification");
    if (mode === "optimistic") {
      assert.ok(reviewed.placement?.placed && reviewed.placement.after !== original.snapshot);
    } else {
      assert.ok(reviewed.placement?.placed === false && reviewed.placement.reason === "gates-unsatisfied");
      assert.deepEqual(reviewed.placement.unmet.map((gate) => gate.state === "stale" && gate.staleReason),
        ["snapshot-changed", "snapshot-changed"]);
      const repeated = accepted(await contract.verify({ index: 1 }));
      assert.notEqual(repeated.snapshot, original.snapshot);
      assert.equal(repeated.placement?.placed, false, "one requirement cannot satisfy the gate");
      assert.equal(accepted(await contract.verify({ index: 2 })).placement?.placed, true);
    }
  });
}

test("cancellation after terminal execution retains the check and stops its admission", async () => {
  const { repository, contract } = await fixture(["true", "printf second", "printf never"]);
  const controller = new AbortController();
  let thirdExecuted = false;
  let result;
  let failure: KeiyakuError | undefined;
  try {
    result = await contract.verify(
      { signal: controller.signal },
      {
        observe: (event) => {
          if (event.kind !== "verification" || event.observation.kind !== "phase") return;
          if (event.observation.index === 3 && event.observation.phase === "declaration") thirdExecuted = true;
          if (
            event.observation.index === 2 &&
            event.observation.phase === "declaration" &&
            event.observation.state === "finished"
          )
            controller.abort(new Error("cancel after terminal execution"));
        },
      },
    );
  } catch (error) {
    assert.ok(error instanceof KeiyakuError);
    assert.equal(error.category, "aborted");
    assert.ok(error.outcome?.kind === "contract");
    failure = error;
    result = error.outcome;
  }
  assert.ok(result && "checks" in result && result.checks);
  assert.deepEqual(
    result.checks.map((check) =>
      check.status !== "stopped" ? [check.index, check.status, check.admission] : [check.index, check.status],
    ),
    [
      [1, "satisfied", "admitted"],
      [2, "satisfied", { kind: "cancelled" }],
    ],
  );
  const text =
    result.kind === "contract"
      ? renderVerb("verify", {}, { kind: "threw", error: failure }, { columns: 400, color: false })
      : renderVerb("verify", {}, { kind: "returned", value: result }, { columns: 400, color: false });
  assert.match(text, /^ {2}verification #1 satisfied · admitted$/mu);
  assert.match(text, /^ {2}verification #2 satisfied · cancelled$/mu);
  assert.match(text, /^ {2}execution-stopped: cancelled: cancel after terminal execution$/mu);
  if (result.kind === "accepted") assert.equal(result.verdict, "incomplete");
  assert.equal(present(await contract.state()).attestations.length, 1);
  assert.deepEqual(pinnedSnapshots(repository), [result.snapshot]);
  assert.doesNotMatch(repository.run(["worktree", "list", "--porcelain"]), /keiyaku-v4-verify-/u);
  assert.equal(thirdExecuted, false);
  assertWireConformance(verifyNormalOutcomeSchema, result, false);
  await contract.abandon();
});

test("changed failure testimony admits a new attestation while identical testimony reuses it", async () => {
  const { repository, contract } = await fixture(["true"]);
  const output = join(repository.path, "failure-output");
  writeFileSync(output, "first failure");
  accepted(
    await contract.amend({
      edits: [{ old: "```bash timeout=1m\ntrue\n```", new: `\`\`\`bash timeout=1m\ncat '${output}'; exit 1\n\`\`\`` }],
    }),
  );
  accepted(await contract.deliver());
  const first = accepted(await contract.verify()).checks[0]!;
  assert.ok(first.status !== "stopped" && first.admission === "admitted");
  const firstState = present(await contract.state());
  writeFileSync(output, "second failure");
  const verified = accepted(await contract.verify());
  const second = verified.checks[0]!;
  assert.ok(second.status !== "stopped" && second.status === "unsatisfied" && second.admission === "admitted");
  assert.match(second.summary, /second failure/u);
  const state = present(await contract.state());
  assert.equal(state.attestations.length, 2);
  assert.notEqual(state.attestations.at(-1)?.entry, firstState.attestations.at(-1)?.entry);
  assert.equal(state.attestations.at(-1)?.data.summary, second.summary);
  assert.ok(verified.placement?.placed === false && verified.placement.reason === "gates-unsatisfied");
  const repeated = accepted(await contract.verify());
  const check = repeated.checks[0]!;
  assert.ok(check.status !== "stopped");
  assert.equal(check.admission, "reused");
  assert.equal(present(await contract.state()).attestations.length, 2);
  await contract.abandon();
});

test("addressed status keeps native Verification evidence as declarations reorder and change", async () => {
  const passing = "test -f candidate.txt";
  const failing = "echo failed; exit 1";
  const { repository, contract } = await fixture([passing, failing]);
  const contracts = Keis.of(await Repo.at(repository.path));
  accepted(await contract.deliver());
  const {
    checks: [pass, fail],
  } = accepted(await contract.verify());
  assert.ok((pass !== undefined && pass.status !== "stopped") && pass.status === "satisfied");
  assert.ok((fail !== undefined && fail.status !== "stopped") && fail.status === "unsatisfied");
  const [passAttestation, failAttestation] = present(await contract.state()).attestations;
  assert.ok(passAttestation && failAttestation);
  const passed = { kind: "attested", verdict: "satisfied", at: passAttestation.at };
  const failed = { kind: "attested", verdict: "unsatisfied", at: failAttestation.at, summary: fail.summary };
  const checked = { gate: "verified", current: "unsatisfied" };
  const passedRequirement = { gate: "verified", requirement: pass.requirement, current: passed };
  const failedRequirement = { gate: "verified", requirement: fail.requirement, current: failed };
  let currentVerification = verificationFences([passing, failing]);
  const amend = async (...scripts: string[]) => {
    const nextVerification = verificationFences(scripts);
    accepted(await contract.amend({ edits: [{ old: currentVerification, new: nextVerification }] }));
    currentVerification = nextVerification;
  };
  const readDetail = async (checkWire = false) => {
    const detail = await contracts.kei(contract.id).observe();
    if (checkWire) assert.deepEqual(JSON.parse(JSON.stringify(detail)), detail);
    assert.ok(detail.kind === "contract");
    return detail;
  };
  let detail = await readDetail(true);
  assert.deepEqual(detail.gates?.filter(({ gate }) => gate === "verified"), [checked]);
  assert.deepEqual(detail.gateDetails?.filter(({ gate }) => gate === "verified"), [{ ...passedRequirement, index: 1 }, { ...failedRequirement, index: 2 }]);
  await amend(failing, passing);
  detail = await readDetail();
  assert.deepEqual(detail.gates?.filter(({ gate }) => gate === "verified"), [checked]);
  assert.deepEqual(detail.gateDetails?.filter(({ gate }) => gate === "verified"), [{ ...failedRequirement, index: 1 }, { ...passedRequirement, index: 2 }]);
  await amend(passing, "echo changed");
  assert.deepEqual((await readDetail()).gateDetails?.filter(({ gate }) => gate === "verified").map(({ current }) => current.kind), ["attested", "missing"]);
  await amend(passing);
  detail = await readDetail();
  assert.deepEqual(detail.gates?.filter(({ gate }) => gate === "verified"), [{ gate: "verified", current: "satisfied" }]);
  assert.deepEqual(detail.gateDetails?.filter(({ gate }) => gate === "verified"), [{ ...passedRequirement, index: 1 }]);
  accepted(await contract.abandon());
});
