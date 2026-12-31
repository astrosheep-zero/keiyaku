import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Keis, Keiyaku, Repo, type ReviewOutcome } from "../src/index.js";
import { decodeJournal, encodeEntry } from "../src/core/facts/codec.js";
import { foldJournal } from "../src/core/facts/fold.js";
import { changeId, contractId, documentKey, journalEntry, snapshotId } from "../src/core/facts/types.js";
import { contractJournalPath } from "../src/git/identity.js";
import { GIT_REF } from "../src/git/repository.js";
import { classifyVerb } from "../src/library/keiyaku-classify.js";
import { contractOutcomeDisposition } from "../src/library/outcome.js";
import { createKeiyakuMcpServer } from "../src/mcp/adapter.js";
import { gateReportSchema } from "../src/protocol/result-leaves.js";
import type { VerificationCheck } from "../src/protocol/verify.js";
import { cliJson } from "./support/cli-fixtures.js";
import { cachedRepositoryAt, commitCandidateFiles, replacePrivateStateLeaf } from "./support/git.js";
import { uniqueEntryUlid } from "./support/journal.js";
import { accepted, commitCandidate, document, present, repositoryWithMain } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";

const journalId = contractId("kei/lifecycle-cycle");

const premise = { contractId: journalId, at: "2026-08-07T00:00:00Z" };

const delivery = journalEntry("deliver", premise, uniqueEntryUlid(1), {
  tenderSnapshot: snapshotId("tender"),
  integration: { predecessor: snapshotId("start"), snapshot: snapshotId("candidate"), changeId: changeId("change") },
  method: "squash",
  policy: { requireBranchesToBeUpToDate: false },
});

test("delivery notes round-trip without changing note-free facts", () => {
  const bytes = encodeEntry(delivery);
  assert.deepEqual(decodeJournal(bytes), [delivery]);
  assert.equal(encodeEntry(decodeJournal(bytes)[0]!), bytes);
  const noted = { ...delivery, data: { ...delivery.data, note: "  exact caller note\nsecond line  " } };
  assert.deepEqual(decodeJournal(encodeEntry(noted)), [noted]);
  assert.throws(() => encodeEntry({ ...noted, data: { ...noted.data, note: " " } }), /data\.deliver\.note/u);
});

test("malformed records and impossible lifecycle histories refuse without inventing status", () => {
  const bind = journalEntry("bind", premise, uniqueEntryUlid(0), {
    coordinates: { start: snapshotId("start"), workspace: "worktree" },
    terms: { document: { bytes: "# Lifecycle cycle\n", key: documentKey("cycle") }, segments: [], gates: [], requirements: {}, after: [] },
  });
  const reintegrated = journalEntry("reintegrated", premise, uniqueEntryUlid(2), {
    predecessor: snapshotId("target"), snapshot: snapshotId("candidate"),
  });
  const claimed = journalEntry("claimed", premise, uniqueEntryUlid(3), { delivery: delivery.entry });
  const abandoned = journalEntry("abandoned", premise, uniqueEntryUlid(4), {});
  assert.throws(() => foldJournal(journalId, [bind, reintegrated]), /reintegrated requires a deliver/u);
  assert.throws(() => foldJournal(journalId, [bind, claimed]), /claimed requires a deliver/u);
  assert.throws(() => foldJournal(journalId, [bind, abandoned, delivery]), /terminal contract cannot accept deliver/u);
  assert.throws(() => decodeJournal("not a journal\n"), /journal entry is not valid JSON/u);
  assert.throws(() => decodeJournal(encodeEntry(bind).replace('"kind":"bind"', '"kind":"bound"')), /unknown journal entry kind: bound/u);
  for (const [fact, diagnostic] of [
    [delivery, /data\.deliver\.integration\.snapshot/u],
    [reintegrated, /data\.reintegrated\.snapshot/u],
  ] as const) {
    assert.throws(() => decodeJournal(encodeEntry(fact).replace('"snapshot":"candidate"', '"snapshot":""')), diagnostic);
  }
  assert.throws(() => gateReportSchema.parse({ gate: "reviewed", current: "passed" }));
});

async function bindAndCommit(gates: readonly string[], runtimeStop = false) {
  const repository = repositoryWithMain();
  const terms = process.platform === "win32" ? document("exit 0").replace("~~~bash ", "~~~pwsh ") : document("exit 0");
  const bound = accepted(await Keis.of(await Repo.at(repository.path)).bind({ terms, gates, target: null }));
  const worktree = bound.worktreePath;
  assert.ok(worktree);
  commitCandidateFiles(repository, worktree, {
    "candidate.txt": "candidate\n",
    ...(runtimeStop ? { ".keiyaku/settings.json": JSON.stringify({
      worktree: { create: [{ name: "reject-candidate", argv: [process.execPath, "-e", "process.exit(7)"], timeoutMs: 5_000 }] },
    }) } : {}),
  });
  return { repository, keiyaku: bound.kei, id: bound.contractId, worktree };
}

test("journal reads ignore unknown envelope and nested keys while append preserves original bytes", async () => {
  const { repository, keiyaku, id } = await bindAndCommit(["reviewed"]);
  const git = await cachedRepositoryAt(repository.path);
  const path = contractJournalPath(id);
  const original = repository.run(["show", `${GIT_REF}:${path}`]);
  const history = await keiyaku.history({ item: "1" });
  const extended = `{"additional":{"opaque":true},${original.slice(1)}`
    .replace('"data":{', '"data":{"additional":null,')
    .replace('"document":{', '"document":{"additional":"future",');
  assert.deepEqual(decodeJournal(extended), decodeJournal(original));
  assert.equal(encodeEntry(decodeJournal(extended)[0]!), original);
  assert.throws(() => decodeJournal(extended.replace('{"additional":', '{ "additional":')), /not canonical/u);

  await replacePrivateStateLeaf(git, path, extended);
  assert.deepEqual(await keiyaku.history({ item: "1" }), history);
  const reviewed = await cliJson<ReviewOutcome>(
    ["-C", repository.path, "review", id, "--satisfied", "--summary", "ordinary review"],
    { environment: { KEIYAKU_ACTOR_ID: "aku/worker/f0d0a002", KEIYAKU_ACTOR_WORLD: repository.path } },
  );
  assert.equal(reviewed.exit, 0, reviewed.stderr);
  accepted(reviewed.value);
  const appended = repository.run(["show", `${GIT_REF}:${path}`]);
  assert.ok(appended.startsWith(extended), "admission must append without rewriting original bytes");
  const next = appended.slice(extended.length);
  const [entry] = decodeJournal(next);
  assert.ok(entry?.kind === "attestation");
  assert.equal(entry.data.summary, "ordinary review");
  assert.equal(encodeEntry(entry), next, "new writes contain only known content");
});

describe("contract-lifecycle verification blocking", { concurrency: 3 }, () => {
  test("pre-delivery verification captures the snapshot the later delivery and review place", async () => {
    const { keiyaku } = await bindAndCommit(["reviewed", "verified"]);
    const verified = accepted(await keiyaku.verify());
    const [check] = verified.checks;
    assert.ok(check?.status === "satisfied");
    assert.equal(check.admission, "admitted");
    const state = present(await keiyaku.state());
    assert.equal(state.attestations.length, 1);
    assert.equal(state.delivery, null);
    assert.ok(verified.placement?.placed === false && verified.placement.reason === "delivery-missing");
    const delivered = accepted(await keiyaku.deliver());

    assert.equal(delivered.admission, undefined);
    assert.equal(delivered.integration, verified.snapshot);
    assert.ok((delivered.placement?.placed === false && delivered.placement.reason === "gates-unsatisfied"));
    assert.equal(delivered.placement.unmet.some(({ gate }) => gate === "verified"), false);
    const reviewed = accepted(await keiyaku.review({ verdict: "satisfied", summary: "Lifecycle review passed" }));

    assert.ok(reviewed.placement?.placed === true);
    assert.equal(reviewed.placement.after, verified.snapshot);
    assert.equal(present(await keiyaku.state()).terminal?.kind, "claimed");
  });

  test("unfinished candidate reuse refuses unauthorized dirty content", async () => {
    const { keiyaku, worktree } = await bindAndCommit(["verified"], true);
    accepted(await keiyaku.deliver());
    const firstEntry = present(await keiyaku.state()).delivery!.entry;
    writeFileSync(join(worktree, "candidate.txt"), "dirty replacement\n");

    const refused = await keiyaku.deliver();
    assert.ok(refused.kind === "refused");
    assert.equal(refused.reason.kind, "dirty-workspace");
    assert.equal(present(await keiyaku.state()).delivery?.entry, firstEntry);
  });
});

test("delivery accepts an identical target through native and MCP outcomes", async (t) => {
  const repository = repositoryWithMain();
  const home = temporaryDirectory(t, "keiyaku-disposition-home-");
  const environment = { HOME: home, USERPROFILE: home, KEIYAKU_HOME: home };
  const facet = Keiyaku.for({ cwd: repository.path, environment, home });
  const bound = accepted(await facet.bind({
    terms: document(), target: "refs/heads/main", gates: ["reviewed"],
  }));
  assert.ok(bound.worktreePath);
  commitCandidate(repository, bound.worktreePath);
  const input = { selector: bound.contractId };
  const pending = accepted(await facet.deliver(input));
  assert.ok(pending.placement?.placed === false && pending.placement.reason === "gates-unsatisfied");
  assert.equal(classifyVerb("deliver", { kind: "returned", value: pending }), "accepted");

  // The target independently acquires the candidate's tree under a different commit.
  writeFileSync(join(repository.path, "candidate.txt"), "candidate\n");
  repository.run(["add", "candidate.txt"]);
  repository.run(["commit", "--quiet", "-m", "target independently acquires candidate"]);
  const delivered = accepted(await facet.deliver(input));
  assert.ok(delivered.placement?.placed === false && delivered.placement.reason === "target-content-identical");
  assert.equal(classifyVerb("deliver", { kind: "returned", value: delivered }), "accepted");

  const adapter = createKeiyakuMcpServer({ cwd: repository.path, environment, version: "test" });
  const client = new Client({ name: "contract-disposition", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await adapter.close(); });
  await Promise.all([client.connect(a), adapter.server.connect(b)]);
  const response = await client.callTool({ name: "deliver", arguments: input });
  assert.equal(response.isError, false);
  assert.equal(response._meta?.["keiyaku/disposition"], "accepted");
  assert.match(JSON.stringify(response.content), /target content identical/u);
});

test("verification admission stops retain failure and retry precedence over a negative verdict", () => {
  type Admission = Extract<VerificationCheck, { status: "unsatisfied" }>["admission"];
  for (const [admission, expected] of [
    ["admitted", "unsatisfied"],
    [{ kind: "cancelled" }, "failed"],
    [{ kind: "retry", reason: "collision" }, "retryable"],
  ] satisfies readonly (readonly [Admission, string])[]) {
    assert.equal(contractOutcomeDisposition({
      kind: "accepted",
      verdict: typeof admission === "string" ? "unsatisfied" : "incomplete",
      checks: [{ index: 1, requirement: "check", status: "unsatisfied", summary: "exit 7", admission }],
    }), expected);
  }
  assert.equal(contractOutcomeDisposition({ kind: "handoff" }), "incomplete");
});
