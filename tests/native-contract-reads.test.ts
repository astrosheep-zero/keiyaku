import { isKeiyakuError } from "../src/errors.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderContractHistory } from "../src/cli/render/contract-history.js";
import { renderContractGuidance } from "../src/contract-guidance.js";
import { classifyVerb } from "../src/library/keiyaku-classify.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import { publishDispatch } from "../src/dispatch/index.js";
import { contractJournalPath } from "../src/git/identity.js";
import {
  GIT_REF,
  readGitPaths,
  repositoryAt,
  updateGitTree,
  updateRefsAtomically,
  writeBlob,
  writeStateCommit,
} from "../src/git/repository.js";
import { Keis, KeiyakuError, Repo } from "../src/index.js";
import { type ContractHistory } from "../src/library/contract-types.js";
import { accepted, commitCandidate, document, present, repositoryWithMain } from "./support/library-verbs.js";
import { withGitShim } from "./support/git.js";

/** Address-bearing row labels: enough to prove order, stable addresses and enrichment placement. */
function rowLabels(history: ContractHistory): readonly string[] {
  assert.ok(history.kind === "contract");
  return history.events.map((event) =>
    event.kind === "dispatch" ? `dispatch ${event.akumaId}` : `${event.kind} ${event.id}`,
  );
}

function dispatchPath(akumaId: string): string {
  return `dispatch/${createHash("sha256").update(akumaId).digest("hex")}.json`;
}

test("Contract history pages journal addresses, and an exact address recovers its own record", async () => {
  const repository = repositoryWithMain();
  const contracts = Keis.of(await Repo.at(repository.path));
  const parent = accepted(await contracts.bind({ terms: document(), target: null }));
  const bound = accepted(
    await contracts.bind({
      terms: document().replace("Call only the package-root API.", "Historical terms. ".repeat(8)),
      target: null,
      gates: ["reviewed"],
    }),
  );
  const original = present(await bound.kei.state()).terms.document.bytes;
  accepted(
    await bound.kei.amend({
      edits: [{ old: "Keep the CLI from owning a second lifecycle.", new: "The amended objective." }],
      after: [parent.contractId],
      target: parent.contractId,
    }),
  );
  const state = present(await bound.kei.state());
  const target = state.coordinates.target;
  assert.ok(typeof target === "object");
  accepted(await bound.kei.review({ verdict: "unsatisfied", summary: "Needs work." }));

  const page = await bound.kei.history();
  assert.deepEqual(rowLabels(page), ["bind 1", "amend 2", "attestation 3"]);
  assert.ok(page.kind === "contract");
  assert.equal(page.lowestRetainedSequence, 1);
  assert.equal(page.highestSequence, 3);
  assert.equal(page.omitted, undefined);
  assert.equal(page.dispatches, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(page)), page);

  const binding = await bound.kei.history({ item: "1" });
  assert.ok(binding.kind === "contract-exact");
  assert.ok(binding.event.kind === "bind");
  assert.equal(binding.event.id, "1");
  assert.equal(binding.event.start, state.coordinates.start);
  assert.equal(binding.event.document, original);
  assert.deepEqual(binding.event.gates, ["reviewed"]);
  assert.deepEqual(binding.event.requirements, state.terms.requirements);
  assert.deepEqual(binding.event.after, []);
  assert.equal(binding.event.target, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(binding)), binding);

  const amendment = await bound.kei.history({ item: "2" });
  assert.ok(amendment.kind === "contract-exact");
  assert.ok(amendment.event.kind === "amend");
  assert.deepEqual(amendment.event, {
    kind: "amend",
    id: "2",
    at: amendment.event.at,
    changes: {
      sections: ["Intent"],
      insertions: 1,
      deletions: 1,
      targetChanged: true,
      afterAdded: [parent.contractId],
    },
    document: state.terms.document.bytes,
    gates: ["reviewed"],
    requirements: state.terms.requirements,
    after: [parent.contractId],
    target: { kind: "contract", contractId: parent.contractId },
    targetIncarnation: target.worktree,
  });
  assert.equal(amendment.previousDocument, original);
  assert.deepEqual(JSON.parse(JSON.stringify(amendment)), amendment);

  const testimony = await bound.kei.history({ item: "3" });
  assert.ok(testimony.kind === "contract-exact" && testimony.event.kind === "attestation");
  assert.equal(testimony.event.summary, "Needs work.");
  assert.deepEqual(page.events, [binding.event, amendment.event, testimony.event]);

  assert.deepEqual(await bound.kei.history({ item: "4" }), {
    kind: "contract-unknown-history",
    contractId: bound.contractId,
  });

  const recent = await bound.kei.history({ before: 3, limit: 2 });
  assert.deepEqual(rowLabels(recent), ["bind 1", "amend 2"]);
  assert.ok(recent.kind === "contract");
  assert.equal(recent.omitted, undefined);
  const boundedAmendment = await bound.kei.history({ since: 1, limit: 1 });
  assert.deepEqual(rowLabels(boundedAmendment), ["amend 2"]);
  assert.ok(boundedAmendment.kind === "contract");
  assert.equal(boundedAmendment.omitted, 1);
  assert.deepEqual(boundedAmendment.events, [amendment.event]);
});

test("Contract history numbers Verification testimony in its historical declarations", async () => {
  const repository = repositoryWithMain();
  const contracts = Keis.of(await Repo.at(repository.path));
  const a = "~~~bash timeout=1m\ntrue\n~~~";
  const b = "~~~bash timeout=1m\nprintf B\n~~~";
  const declarations = [a, a, b].join("\n\n");
  const { kei, worktreePath } = accepted(await contracts.bind({
    terms: `${document()}\n## Verification\n\n${declarations}\n`,
    gates: ["verified"],
  }));
  assert.ok(worktreePath);
  commitCandidate(repository, worktreePath);
  const check = accepted(await kei.verify({ index: 3 })).checks[0];
  assert.ok(check?.status === "satisfied");
  assert.equal(check.index, 3);
  const before = await kei.observe();
  assert.ok(before.kind === "contract");
  assert.equal(before.gateDetails?.find(({ requirement }) => requirement === check.requirement)?.index, 3);

  accepted(await kei.amend({ edits: [{ old: declarations, new: [b, a, a].join("\n\n") }] }));
  const history = await kei.history({ since: 1 });
  assert.ok(history.kind === "contract");
  const row = history.events.find((event) => event.kind === "attestation" && event.requirement === check.requirement);
  assert.ok(row?.kind === "attestation");
  assert.equal(row.position, check.index);
  assert.equal(row.requirementCount, 3);
  const exact = await kei.history({ item: row.id });
  assert.ok(exact.kind === "contract-exact");
  assert.deepEqual(exact.event, row);
});

async function overwriteAuthority(path: string, changes: ReadonlyMap<string, string>): Promise<void> {
  const git = await repositoryAt(path);
  const snapshot = await readGitPaths(git, []);
  const blobs = new Map(
    await Promise.all([...changes].map(async ([key, bytes]) => [key, { oid: await writeBlob(git, bytes) }] as const)),
  );
  const tree = await updateGitTree(git, snapshot.tree, blobs);
  const commit = await writeStateCommit({ repository: git, tree, parent: snapshot.commit });
  assert.equal(
    (await updateRefsAtomically(git, [{ ref: GIT_REF, newOid: commit, expectedOid: snapshot.commit }])).kind,
    "published",
  );
}

test("retired journal lines are ignored without rewriting them or blocking live appends", async () => {
  const raw = repositoryWithMain();
  const { kei, contractId } = accepted(await Keis.of(await Repo.at(raw.path)).bind({ terms: document(), target: null }));
  const original = present(await kei.state());
  const path = contractJournalPath(contractId);
  const readJournal = () => raw.run(["show", `${GIT_REF}:${path}`]);
  const retiredLine = (data: object, suffix: string) => JSON.stringify({
    at: "2026-08-06T00:00:00Z", contract: contractId, data,
    entry: `01ARZ3NDEKTSV4RRFFQ69G5FA${suffix}`, kind: "arc", v: 1,
  });
  const historical = readJournal()
    + retiredLine({ body: "Old body", seq: 2, title: "Second" }, "1") + "\n"
    + retiredLine({ brief: "Old brief", objective: "Old objective", seq: 1, title: "First" }, "2") + "\n";
  await overwriteAuthority(raw.path, new Map([[path, historical]]));

  const observed = present(await kei.state());
  assert.deepEqual({ ...observed, head: original.head }, original);
  assert.doesNotMatch(renderContractGuidance(observed), /^## Arc$/mu);
  assert.deepEqual(rowLabels(await kei.history()), ["bind 1"]);

  const edit = { edits: [{ old: "Call only the package-root API.", new: "Live amended terms." }] };
  if (process.platform === "win32") {
    accepted(await kei.amend(edit));
  } else {
    // Publish successfully but lose Git's response, forcing recovery from the raw journal.
    await withGitShim([
      'if [ "$1 $2" = "update-ref --stdin" ]; then',
      '  "$KEIYAKU_REAL_GIT" "$@" || exit $?',
      "  kill -TERM $$",
      "fi",
      'exec "$KEIYAKU_REAL_GIT" "$@"',
    ].join("\n"), {}, async (gitPath) => {
      const handle = Keis.of(await Repo.at(raw.path, { gitPath })).kei(contractId);
      accepted(await handle.amend(edit));
    });
  }
  assert.ok(readJournal().startsWith(historical));
  assert.deepEqual(rowLabels(await kei.history()), ["bind 1", "amend 2"]);
});

test("Contract history retains journal anchors and proved Dispatch links under partial coverage", async () => {
  const raw = repositoryWithMain();
  const contracts = Keis.of(await Repo.at(raw.path));
  const bound = accepted(await contracts.bind({ terms: document(), target: null }));
  accepted(
    await bound.kei.amend({
      edits: [{ old: "Keep the CLI from owning a second lifecycle.", new: "Retained amended objective." }],
    }),
  );
  const git = await repositoryAt(raw.path);
  const member = parseAkumaId("aku/worker/00000001").id;
  const unrelated = parseAkumaId("aku/worker/00000002").id;
  assert.equal(
    (await publishDispatch({ repository: git, akumaId: member, contractId: bound.contractId })).kind,
    "dispatched",
  );
  const enriched = await bound.kei.history();
  assert.deepEqual(rowLabels(enriched), ["bind 1", "amend 2", `dispatch ${member}`]);
  assert.ok(enriched.kind === "contract");
  assert.equal(enriched.dispatches, undefined);
  assert.equal(
    classifyVerb("history", { kind: "returned", value: enriched }),
    "accepted",
  );

  const badPath = dispatchPath(unrelated);
  await overwriteAuthority(
    raw.path,
    new Map([
      [
        badPath,
        `${JSON.stringify({ akuId: unrelated, contractId: "kei/unrelated", dispatchedAt: "2026-08-09T00:00:00.000Z" })}\n`,
      ],
    ]),
  );
  const history = await bound.kei.history();
  assert.deepEqual(rowLabels(history), rowLabels(enriched));
  assert.ok(history.kind === "contract");
  assert.deepEqual(history.dispatches, {
    kind: "partial", count: 1, category: "authority-corruption", diagnostic: `Dispatch has invalid fields: ${badPath}`,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(history)), history);
  const page = await bound.kei.history({ limit: 1 });
  assert.deepEqual(rowLabels(page), ["amend 2", `dispatch ${member}`]);
  assert.ok(page.kind === "contract");
  assert.equal(page.omitted, 1);
  assert.deepEqual(page.dispatches, history.dispatches);
  const text = renderContractHistory(page);
  assert.ok(text.includes(`dispatched ${member}`));
  assert.match(text, /Dispatch history partial · 1 skipped · authority-corruption/u);
  assert.ok(text.includes(badPath));
  await overwriteAuthority(raw.path, new Map([[contractJournalPath(bound.contractId), "not a journal\n"]]));
  for (const request of [undefined, { item: "1" }] as const) {
    await assert.rejects(bound.kei.history(request), (error: unknown) => {
      assert.ok(error instanceof KeiyakuError);
      assert.equal(error.category, "authority-corruption");
      assert.ok(isKeiyakuError(error.cause, "authority-corruption"));
      return true;
    });
  }
});

test("failed Dispatch acquisition leaks no frames and exact journal reads never request it", {
  skip: process.platform === "win32",
}, async () => {
  const raw = repositoryWithMain();
  const bound = accepted(await Keis.of(await Repo.at(raw.path)).bind({ terms: document(), target: null }));
  const git = await repositoryAt(raw.path);
  const member = parseAkumaId("aku/worker/00000001").id;
  assert.equal((await publishDispatch({ repository: git, akumaId: member, contractId: bound.contractId })).kind, "dispatched");
  const expected = await bound.kei.history({ item: "1" });
  const oid = raw.run(["rev-parse", `${GIT_REF}:${dispatchPath(member)}`]).trim();
  const dispatchTree = raw.run(["rev-parse", `${GIT_REF}:dispatch`]).trim();
  for (const problem of ["exit", "frame"]) {
    const trace = join(raw.path, `dispatch-${problem}.trace`);
    await withGitShim(`
if [ "$1" = ls-tree ]; then
  for arg do
    if [ "$arg" = "$DISPATCH_TREE" ]; then printf 'directory\n' >> "$TRACE"; fi
  done
fi
if [ "$1" = cat-file ] && [ "$2" = --batch ]; then
  input=$(cat)
  case "$input" in
    *"$DISPATCH_OID"*)
      printf 'attempt\n' >> "$TRACE"
      printf '%s\n' "$input" | "$KEIYAKU_REAL_GIT" "$@" || exit $?
      if [ "$PROBLEM" = exit ]; then exit 42; fi
      printf 'invalid trailing frame'
      exit 0
      ;;
  esac
  printf '%s\n' "$input" | "$KEIYAKU_REAL_GIT" "$@"
  exit $?
fi
exec "$KEIYAKU_REAL_GIT" "$@"
`, { DISPATCH_OID: oid, DISPATCH_TREE: dispatchTree, TRACE: trace, PROBLEM: problem }, async (gitPath) => {
      const contracts = Keis.of(await Repo.at(raw.path, { gitPath }));
      const kei = contracts.kei(bound.contractId);
      assert.deepEqual(await kei.history({ item: "1" }), expected);
      const catalogue = await contracts.list();
      assert.ok(catalogue.rows?.some(({ id }) => id === bound.contractId));
      assert.equal(existsSync(trace), false);
      const history = await kei.history();
      assert.deepEqual(rowLabels(history), ["bind 1"]);
      assert.ok(history.kind === "contract");
      assert.equal(history.dispatches?.kind, "unavailable");
      assert.equal(history.dispatches?.category, "internal");
      assert.match(history.dispatches!.diagnostic, problem === "exit" ? /exit.*42/u : /malformed cat-file.*trailing bytes/u);
      assert.equal(readFileSync(trace, "utf8"), "attempt\n", "cached directory, one acquisition, no per-record retry");
    });
  }
});
