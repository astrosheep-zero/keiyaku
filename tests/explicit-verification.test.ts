import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Keis, KeiyakuError, Repo, Settings, type ExecutionObservation, type VerifyOutcome } from "../src/index.js";
import { classifyVerb } from "../src/library/keiyaku-classify.js";
import { modelOutputSchemas, projectModelOutput } from "../src/library/model-tools.js";
import { VERIFICATION_REF_NAMESPACE, verificationSnapshotRef } from "../src/git/repository.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { accepted, commitCandidate, document, present, repositoryWithMain } from "./support/library-verbs.js";
import { deferred } from "./support/process.js";
import { assertWireConformance } from "./support/schema-parity.js";

const fences = (scripts: readonly string[]) =>
  scripts.map((script) => `\`\`\`bash timeout=1m\n${script}\n\`\`\``).join("\n\n") + "\n";
const shellPath = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;

function writeSettings(cwd: string, config: object): void {
  mkdirSync(join(cwd, ".keiyaku"), { recursive: true });
  writeFileSync(join(cwd, ".keiyaku", "settings.json"), JSON.stringify(config));
}

async function fixture(
  scripts: readonly string[] | ((root: string) => readonly string[]),
  options: {
    mode?: "optimistic" | "strict";
    hooks?: (root: string) => object;
  } = {},
) {
  const repository = repositoryWithMain();
  const root = repository.path;
  if (options.mode) writeSettings(root, { verification: { mode: options.mode } });
  const repo = await Repo.at(root);
  const keis = Keis.of(
    repo,
    options.mode ? { settings: await Settings.load({ cwd: root, home: join(root, ".git", "home") }) } : undefined,
  );
  const verification = fences(typeof scripts === "function" ? scripts(root) : scripts);
  const { kei: contract, worktreePath: worktree } = accepted(
    await keis.bind({
      terms: `${document()}\n## Verification\n\n${verification}`,
      gates: ["reviewed", "verified"],
    }),
  );
  assert.ok(worktree);
  if (options.hooks) {
    writeSettings(worktree, { worktree: options.hooks(root) });
    repository.run(["-C", worktree, "add", ".keiyaku/settings.json"]);
  }
  commitCandidate(repository, worktree);
  return { repository, keis, contract, worktree, verification };
}

type TestRepository = ReturnType<typeof repositoryWithMain>;
const pinnedSnapshots = (repository: TestRepository) =>
  repository
    .run(["for-each-ref", "--format=%(objectname)", VERIFICATION_REF_NAMESPACE])
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort();
function wireVerify(verified: VerifyOutcome): void {
  assertWireConformance(modelOutputSchemas.verify, projectModelOutput("verify", verified));
}

function cleanupFinished(event: ExecutionObservation): boolean {
  return (
    event.kind === "verification" &&
    event.observation.kind === "phase" &&
    event.observation.phase === "cleanup" &&
    event.observation.state === "finished"
  );
}

test("literal admitted snapshots survive replacement, GC, repair and exact delivery until retirement", async () => {
  const { repository, keis, contract, worktree } = await fixture([
    "true",
    "grep -qx candidate candidate.txt",
    "test -f candidate.txt",
  ]);
  const head = repository.run(["-C", worktree, "rev-parse", "HEAD"]).trim();
  const first = accepted(await contract.verify({ index: 1 }));
  assert.equal(first.checks[0]?.status, "satisfied");
  const parent = repository.run(["rev-parse", `${first.snapshot}^`]).trim();
  repository.run(["replace", first.snapshot, parent]);
  const literal = accepted(await contract.verify({ index: 2 }));
  assert.equal(literal.snapshot, first.snapshot);
  assert.equal(literal.checks[0]?.status, "satisfied");

  const beforeReuse = present(await contract.state());
  const object = join(repository.path, ".git", "objects", first.snapshot.slice(0, 2), first.snapshot.slice(2));
  const displaced = `${object}.displaced`;
  try {
    const stopped = accepted(
      await contract.verify(
        { index: 1 },
        {
          observe(event) {
            if (cleanupFinished(event)) renameSync(object, displaced);
          },
        },
      ),
    ).checks[0];
    assert.ok(stopped?.status === "satisfied" && typeof stopped.admission !== "string");
    assert.equal(
      stopped.admission.kind,
      "candidate-unavailable",
      "a replacement cannot prove the recorded commit exists",
    );
    assert.deepEqual(present(await contract.state()), beforeReuse);
  } finally {
    if (existsSync(displaced)) renameSync(displaced, object);
    repository.run(["replace", "-d", first.snapshot]);
  }

  writeFileSync(join(worktree, "candidate.txt"), "changed\n");
  repository.run(["-C", worktree, "commit", "-aqm", "change the candidate"]);
  const second = accepted(await contract.verify({ index: 2 }));
  assert.equal(second.checks[0]?.status, "unsatisfied");
  assert.notEqual(first.snapshot, second.snapshot);
  const snapshots = [first.snapshot, second.snapshot].sort();
  repository.run(["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"]);
  repository.run(["gc", "--prune=now"]);
  assert.deepEqual(pinnedSnapshots(repository), snapshots);
  for (const snapshot of snapshots) assert.equal(repository.run(["cat-file", "-t", snapshot]).trim(), "commit");

  repository.run(["update-ref", "-d", verificationSnapshotRef(contract.id, first.snapshot)]);
  const beforeRepair = present(await contract.state());
  await keis.reconcile({ contract: contract.id });
  assert.deepEqual(pinnedSnapshots(repository), snapshots);
  assert.deepEqual(present(await contract.state()), beforeRepair);

  repository.run(["-C", worktree, "reset", "--hard", head]);
  assert.equal(accepted(await contract.deliver()).integration, first.snapshot);
  const reviewed = accepted(await contract.review({ verdict: "satisfied", summary: "Reviewed exact candidate" }));
  assert.ok(reviewed.placement?.placed === false && reviewed.placement.reason === "gates-unsatisfied");
  const verified = accepted(await contract.verify({ index: 3 }));
  assert.ok(verified.placement?.placed && verified.placement.after === first.snapshot);
  assert.deepEqual(pinnedSnapshots(repository), []);
});

function emittingHook(name: string) {
  return { name, argv: ["bash", "-c", `printf ${name}-output`], timeoutMs: 5_000 };
}

test("native checks run in document order and independent scratch, then retain evidence through reorder and edits", async () => {
  const red = "echo created > scratch-only; printf red; exit 7";
  const green = 'test ! -e scratch-only && test -f candidate.txt && printf "%*s" 40000 "" | tr " " x';
  const { contract, verification } = await fixture([red, green], {
    hooks: () => ({ create: [emittingHook("setup")], destroy: [emittingHook("cleanup")] }),
  });
  const barrier = deferred();
  const events: ExecutionObservation[] = [];
  const verify = async (index?: number) => {
    const result = accepted(
      await contract.verify(index === undefined ? {} : { index }, {
        observe(event) {
          events.push(event);
          if (index === undefined) throw new Error("observer unavailable");
          return barrier.promise;
        },
      }),
    );
    wireVerify(result);
    return result;
  };
  const observed = () => events.filter((event) => event.kind === "verification");
  const run = await verify();
  const [fail, pass] = run.checks;
  assert.ok(fail?.status === "unsatisfied" && fail.admission === "admitted" && fail.retainedPath);
  assert.ok(pass?.status === "satisfied" && pass.admission === "admitted" && pass.retainedPath === undefined);
  assert.equal(readFileSync(join(fail.retainedPath, "scratch-only"), "utf8"), "created\n");
  const firstAdmission = events.findIndex((event) => event.kind === "admitted");
  const secondCheck = events.findIndex((event) => event.kind === "verification" && event.observation.index === 2);
  assert.ok(firstAdmission >= 0 && firstAdmission < secondCheck);
  assert.deepEqual([fail.index, pass.index], [1, 2]);
  function assertCoordinates(
    snapshot: typeof run.snapshot,
    requirement: string,
    index: number,
    events: ReturnType<typeof observed>,
  ) {
    for (const event of events) {
      assert.equal(event.contractId, contract.id);
      assert.equal(event.snapshot, snapshot);
      const { observation } = event;
      assert.deepEqual(
        [observation.snapshot, observation.requirement, observation.index, observation.total],
        [snapshot, requirement, index, 2],
      );
    }
  }
  for (const check of [fail, pass]) {
    const events = observed().filter(({ observation }) => observation.index === check.index);
    assertCoordinates(run.snapshot, check.requirement, check.index, events);
    const observations = events.map(({ observation }) => observation);
    assert.deepEqual(
      [...new Set(observations.map(({ phase }) => phase))],
      ["materialize", "setup", "declaration", "cleanup"],
    );
    const output = (phase: string) =>
      observations.flatMap((event) => (event.kind === "output" && event.phase === phase ? [event.text] : [])).join("");
    assert.equal(output("setup"), "setup-output");
    assert.equal(output("declaration"), check === pass ? "x".repeat(40000) : "red");
    assert.equal(output("cleanup"), "cleanup-output");
  }

  events.length = 0;
  try {
    const repeat = await verify(2);
    assert.deepEqual(repeat.checks, [{ ...pass, admission: "reused" }]);
    const repeated = observed();
    assert.ok(repeated.some(({ observation }) => observation.kind === "output" && observation.phase === "declaration"));
    assertCoordinates(repeat.snapshot, pass.requirement, 2, repeated);
  } finally {
    barrier.resolve();
  }
  const state = present(await contract.state());
  assert.equal(state.delivery, null);
  assert.deepEqual(
    state.attestations.map(({ data }) => data.requirement),
    [fail.requirement, pass.requirement],
  );
  accepted(await contract.deliver());
  const [failed, passed] = state.attestations;
  const failDetail = {
    gate: "verified",
    requirement: fail.requirement,
    current: { kind: "attested", verdict: "unsatisfied", at: failed!.at, summary: fail.summary },
  };
  const passDetail = {
    gate: "verified",
    requirement: pass.requirement,
    current: { kind: "attested", verdict: "satisfied", at: passed!.at },
  };
  let current = verification;
  const details = async (scripts?: readonly string[]) => {
    if (scripts) {
      const next = fences(scripts);
      accepted(await contract.amend({ reason: "Update the verification declaration.", edits: [{ oldText: current, newText: next }] }));
      current = next;
    }
    const detail = await contract.observe();
    assert.ok(detail.kind === "contract");
    assert.deepEqual(JSON.parse(JSON.stringify(detail)), detail);
    return {
      verdict: detail.gates?.find(({ gate }) => gate === "verified")?.current,
      requirements: detail.gateDetails?.filter(({ gate }) => gate === "verified"),
    };
  };
  assert.deepEqual(await details(), {
    verdict: "unsatisfied",
    requirements: [
      { ...failDetail, index: 1 },
      { ...passDetail, index: 2 },
    ],
  });
  assert.deepEqual(await details([green, red]), {
    verdict: "unsatisfied",
    requirements: [
      { ...passDetail, index: 1 },
      { ...failDetail, index: 2 },
    ],
  });
  const changed = await details([green, "echo changed"]);
  assert.deepEqual(
    changed.requirements?.map(({ current }) => current.kind),
    ["attested", "missing"],
  );
  assert.equal(changed.verdict, "missing");
  assert.deepEqual(await details([green]), { verdict: "satisfied", requirements: [{ ...passDetail, index: 1 }] });
  accepted(await contract.abandon());
  assert.equal(existsSync(fail.retainedPath), false);
});

test("a later setup stop preserves an earlier red admission and outranks its verdict", async () => {
  const { contract } = await fixture(["exit 7", "true", "true"], {
    hooks: (root) => ({
      create: [
        {
          name: "prepare-once",
          argv: ["bash", "-c", `set -o noclobber; echo prepared > ${shellPath(join(root, ".git", "setup-once"))}`],
          timeoutMs: 5_000,
        },
      ],
    }),
  });
  const result = accepted(await contract.verify());
  assert.equal(result.checks.length, 2);
  const [red, stopped] = result.checks;
  assert.ok(red?.status === "unsatisfied" && red.admission === "admitted");
  assert.ok(stopped?.status === "stopped" && stopped.stop.kind === "environment-hook-failure");
  assert.equal(stopped.stop.name, "prepare-once");
  assert.equal(stopped.index, 2);
  assert.deepEqual(
    present(await contract.state()).attestations.map(({ data }) => data.requirement),
    [red.requirement],
  );
  assert.equal(classifyVerb("verify", { kind: "returned", value: result }), "failed");
  assert.ok(result.checks.every(({ retainedPath }) => retainedPath !== undefined && existsSync(retainedPath)));
  accepted(await contract.abandon());
});

for (const mode of ["strict", "optimistic"] as const) {
  test(`${mode} Verification after clean target movement`, async () => {
    const { repository, contract } = await fixture(["test -f candidate.txt", "true"], { mode });
    accepted(await contract.deliver());
    const original = accepted(await contract.verify());
    const testimony = present(await contract.state()).attestations;
    writeFileSync(join(repository.path, "target-only.txt"), "moved\n");
    repository.run(["add", "target-only.txt"]);
    repository.run(["commit", "--quiet", "-m", "advance target"]);

    const events: ExecutionObservation[] = [];
    const reviewed = accepted(
      await contract.review(
        { verdict: "satisfied", summary: "Reviewed unchanged patch" },
        {
          observe: (event) => {
            events.push(event);
          },
        },
      ),
    );
    assert.equal(
      events.some(({ kind }) => kind === "verification"),
      false,
    );
    assert.deepEqual(
      present(await contract.state()).attestations.filter(({ data }) => data.gate === "verified"),
      testimony,
    );
    if (mode === "optimistic") {
      assert.ok(reviewed.placement?.placed && reviewed.placement.after !== original.snapshot);
      return;
    }
    assert.ok(reviewed.placement?.placed === false && reviewed.placement.reason === "gates-unsatisfied");
    assert.deepEqual(
      reviewed.placement.unmet.map((gate) => gate.state === "stale" && gate.staleReason),
      ["snapshot-changed", "snapshot-changed"],
    );
    const repeated = accepted(await contract.verify({ index: 1 }));
    assert.notEqual(repeated.snapshot, original.snapshot);
    assert.equal(repeated.placement?.placed, false, "one requirement cannot satisfy the gate");
    assert.equal(accepted(await contract.verify({ index: 2 })).placement?.placed, true);
  });
}

test("cancellation after terminal execution retains the check and stops its admission", async () => {
  const { repository, contract } = await fixture(["true", "printf second", "printf never"]);
  const controller = new AbortController();
  const events: ExecutionObservation[] = [];
  const completion = await contract
    .verify(
      { signal: controller.signal },
      {
        observe(event) {
          events.push(event);
          if (
            event.kind === "verification" &&
            event.observation.kind === "phase" &&
            event.observation.index === 2 &&
            event.observation.phase === "declaration" &&
            event.observation.state === "finished"
          ) {
            controller.abort(new Error("cancel after terminal execution"));
          }
        },
      },
    )
    .then(
      (value) => ({ kind: "returned" as const, value: accepted(value) }),
      (error: unknown) => {
        assert.ok(error instanceof KeiyakuError && error.category === "aborted" && error.outcome?.kind === "contract");
        return { kind: "threw" as const, error, outcome: error.outcome };
      },
    );
  const result = completion.kind === "returned" ? completion.value : completion.outcome;
  assert.deepEqual(
    result.checks?.map((check) => [check.index, check.status, check.status !== "stopped" && check.admission]),
    [
      [1, "satisfied", "admitted"],
      [2, "satisfied", { kind: "cancelled" }],
    ],
  );
  const receipt = renderVerb("verify", {}, completion, { columns: 400, color: false });
  assert.match(receipt, /^ {2}verification #1 satisfied \u00b7 admitted$/mu);
  assert.match(receipt, /^ {2}verification #2 satisfied \u00b7 cancelled$/mu);
  assert.match(receipt, /^ {2}execution-stopped: cancelled: cancel after terminal execution$/mu);
  if (result.kind === "accepted") assert.equal(result.verdict, "incomplete");
  assert.equal(present(await contract.state()).attestations.length, 1);
  assert.deepEqual(pinnedSnapshots(repository), [result.snapshot]);
  assert.doesNotMatch(repository.run(["worktree", "list", "--porcelain"]), /keiyaku-v4-verify-/u);
  assert.equal(
    events.some((event) => event.kind === "verification" && event.observation.index === 3),
    false,
  );
  accepted(await contract.abandon());
});

test("changed failure testimony admits new evidence; identical failure reuses it without removing another scene", async () => {
  const { repository, contract } = await fixture((root) => [
    `cat ${shellPath(join(root, ".git", "failure-output"))}; exit 1`,
    "exit 7",
  ]);
  const output = join(repository.path, ".git", "failure-output");
  writeFileSync(output, "first failure");
  accepted(await contract.deliver());
  const [first, other] = accepted(await contract.verify()).checks;
  assert.ok(first?.status === "unsatisfied" && first.admission === "admitted" && first.retainedPath);
  assert.ok(other?.status === "unsatisfied" && other.retainedPath);
  assert.notEqual(first.retainedPath, other.retainedPath);
  assert.ok([first.retainedPath, other.retainedPath].every(existsSync));

  writeFileSync(output, "second failure");
  const verified = accepted(await contract.verify({ index: 1 }));
  const changed = verified.checks[0];
  assert.ok(changed?.status === "unsatisfied" && changed.admission === "admitted" && changed.retainedPath);
  assert.match(changed.summary, /second failure/u);
  assert.ok(verified.placement?.placed === false && verified.placement.reason === "gates-unsatisfied");
  const state = present(await contract.state());
  assert.equal(state.attestations.length, 3);
  assert.equal(state.attestations.at(-1)?.data.summary, changed.summary);
  const repeated = accepted(await contract.verify({ index: 1 }));
  assert.deepEqual(repeated.checks, [{ ...changed, admission: "reused" }]);
  assert.deepEqual(present(await contract.state()).attestations, state.attestations);
  assert.ok(existsSync(other.retainedPath));
  accepted(await contract.abandon());
  assert.ok([changed.retainedPath, other.retainedPath].every((path) => !existsSync(path)));
});
