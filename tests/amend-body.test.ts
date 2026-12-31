import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { prepareAmendDocument, type DocumentEdit } from "../src/document/amend.js";
import { decodeContractDocument } from "../src/document/decode.js";
import { Keis, KeiyakuError, Repo } from "../src/index.js";
import { runCli } from "./support/cli-fixtures.js";
import { makeGitRepository } from "./support/git.js";
import { accepted, document, present, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";

function sampleDocument(overrides: Readonly<{ title?: string; verification?: string }> = {}): string {
  return contractMarkdown(overrides.title ?? "Current", {
    Intent: "current\n\n### Keep\n\nbefore\n\n### Drop\n\nremove\n",
    Design: "design\n",
    Region: "~~~\nsrc/**\n~~~",
    ...(overrides.verification === undefined
      ? { Verification: "```bash timeout=5m\ntrue\n```" }
      : overrides.verification === ""
        ? {}
        : { Verification: overrides.verification }),
    Notes: "first\n",
  });
}

function applyEdits(edits: readonly DocumentEdit[], source = sampleDocument()) {
  const current = decodeContractDocument(source);
  return prepareAmendDocument(edits)(current);
}

test("amend applies ordered old/new replacements across title, core sections, Verification, and extensions", () => {
  const result = applyEdits([
    { old: "# Current", new: "# Renamed Contract" },
    { old: "current\n", new: "current\n\nmore\n" },
    { old: "src/**", new: "lib/**" },
    { old: "### Drop\n\nremove\n", new: "### Added\n\nadded\n" },
    { old: "```bash timeout=5m\ntrue\n```", new: "```zsh timeout=5m\nprint ok\n```" },
    { old: "## Notes\nfirst\n", new: "## Notes\nfirst\n\nsecond\n\n## Extra\nextra\n" },
  ]);
  const amended = result.document;
  assert.equal(amended.title, "Renamed Contract");
  assert.equal(amended.intent.trim(), "current\n\nmore\n\n### Keep\n\nbefore\n\n### Added\n\nadded");
  assert.deepEqual(amended.region, ["lib/**"]);
  assert.deepEqual(amended.verification, [{ executor: "zsh", script: "print ok", timeoutMs: 300_000 }]);
  assert.deepEqual(
    amended.extensions.map(({ title, content }) => ({ title, content: content.trim() })),
    [
      { title: "Notes", content: "first\n\nsecond" },
      { title: "Extra", content: "extra" },
    ],
  );
  assert.deepEqual([...result.changedSections], ["title", "intent", "region", "verification", "notes", "extra"]);
});

test("amend can remove optional Verification and extensions while refusing removal of required sections or blank title", () => {
  const removed = applyEdits([
    { old: "\n\n## Verification\n```bash timeout=5m\ntrue\n```", new: "" },
    { old: "\n\n## Notes\nfirst\n", new: "" },
  ]);
  assert.deepEqual(removed.document.verification, []);
  assert.equal(removed.document.verificationBody, undefined);
  assert.deepEqual(removed.document.extensions, []);
  assert.deepEqual([...removed.changedSections], ["verification", "notes"]);

  assert.throws(() => applyEdits([{ old: "\n\n## Design\ndesign\n", new: "" }]), {
    name: "KeiyakuError",
    category: "invalid-input",
    message: "contract document is missing ## Design",
  });
  assert.throws(() => applyEdits([{ old: "# Current", new: "#   " }]), {
    name: "KeiyakuError",
    category: "invalid-input",
    message: "contract document requires exactly one H1 title",
  });
  assert.throws(() => applyEdits([{ old: "## Notes\nfirst\n", new: "## Gates\nforbidden\n" }]), {
    name: "KeiyakuError",
    category: "invalid-input",
    message: "gates is not a contract Markdown section",
  });
});

test("amend requires timeout for edited Verification while tolerating untouched legacy Verification", () => {
  const legacy = sampleDocument({ verification: "```bash\ntrue\n```" });
  const unrelated = applyEdits([{ old: "design\n", new: "updated design\n" }], legacy);
  assert.equal(unrelated.document.design.trim(), "updated design");
  assert.throws(
    () => applyEdits([{ old: "```bash\ntrue\n```", new: "~~~bash\necho ok\n~~~" }], legacy),
    /must specify timeout=<duration>/u,
  );
  const withoutVerification = sampleDocument({ verification: "" });
  assert.throws(
    () => applyEdits([{ old: "## Notes", new: "## Verification\n```bash\ntrue\n```\n\n## Notes" }], withoutVerification),
    /must specify timeout=<duration>/u,
  );
});

test("amend keeps persisted legacy 5-section Contracts editable without requiring migration", () => {
  const legacy = decodeContractDocument(
    contractMarkdown("Legacy", {
      Context: "before",
      Objective: "ship",
      Design: "old design",
      Region: "src/**",
      Criteria: "done",
    }),
    { allowLegacySections: true },
  );
  const edited = prepareAmendDocument([{ old: "ship", new: "ship cleanly" }])(legacy);
  assert.deepEqual([...edited.changedSections], ["objective"]);
  assert.equal(edited.document.intent.trim(), "ship cleanly");
});

test("amend refuses missing, ambiguous, empty, identical, and cancelling edits and preserves untouched bytes", () => {
  const current = decodeContractDocument(sampleDocument().replace("current\n", "current  \r\n"));
  assert.match(current.document.bytes, /current  \r\n/u);
  const prepared = prepareAmendDocument([{ old: "design", new: "updated design" }]);
  const amended = prepared(current);
  assert.deepEqual([...amended.changedSections], ["design"]);
  const start = current.document.bytes.indexOf("## Design");
  const end = current.document.bytes.indexOf("## Region");
  assert.equal(amended.document.document.bytes.slice(0, start), current.document.bytes.slice(0, start));
  assert.equal(
    amended.document.document.bytes.slice(amended.document.document.bytes.indexOf("## Region")),
    current.document.bytes.slice(end),
  );

  assert.throws(() => prepareAmendDocument([]), /at least one edit/u);
  assert.throws(() => prepareAmendDocument([{ old: "", new: "x" }]), /old string must be nonempty/u);
  assert.throws(() => prepareAmendDocument([{ old: "design", new: "design" }]), /identical/u);
  assert.throws(() => prepareAmendDocument([{ old: "not present", new: "x" }])(current), /did not match/u);
  assert.throws(() => prepareAmendDocument([{ old: "\n", new: " " }])(current), /matched multiple times/u);
  assert.throws(
    () =>
      prepareAmendDocument([
        { old: "design", new: "temp" },
        { old: "temp", new: "design" },
      ])(current),
    /produced no change/u,
  );
});

test("malformed amend edits declare invalid input before Git observation", async () => {
  const repository = makeGitRepository();
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const log = join(repository.path, "git-observations");
  const previousTrace = process.env.GIT_TRACE;
  process.env.GIT_TRACE = log;
  try {
    const repo = await Repo.at(repository.path);
    const before = readFileSync(log, "utf8");
    assert.match(before, /worktree list/u, "repository discovery proves Git observation tracing is active");
    const contract = Keis.of(repo).kei("kei/missing" as never);
    await assert.rejects(
      () => contract.amend({ edits: [{ old: "same", new: "same" }] }),
      (error: unknown) => {
        assert.ok(error instanceof KeiyakuError);
        assert.equal(error.category, "invalid-input");
        assert.match(error.message, /identical/u);
        return true;
      },
    );
    assert.equal(readFileSync(log, "utf8"), before, "invalid amendment input performs no Git observation");
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previousTrace;
  }
});

test("empty amendments admit no fact; only explicit empties clear prerequisites and gates", async () => {
  const contracts = Keis.of(await Repo.at(repositoryWithMain().path));
  const terms = document();
  const prerequisite = accepted(await contracts.bind({ terms, target: null, gates: [] }));
  const { kei, contractId } = accepted(await contracts.bind({
    terms, target: null, gates: ["reviewed"], after: [prerequisite.contractId],
  }));
  const state = async () => present(await kei.state());
  const before = await state();

  const outcome = await kei.amend({});

  assert.deepEqual(outcome, { kind: "accepted", contractId });
  const after = await state();
  assert.equal(after.head, before.head, "an unchanged amendment admits no journal entry");
  assert.deepEqual(after.terms, before.terms);
  assert.deepEqual(after.terms.after, [prerequisite.contractId]);
  assert.deepEqual(after.terms.gates, ["reviewed"]);

  accepted(await kei.amend({
    edits: [{ old: "Keep the CLI from owning a second lifecycle.", new: "A sharpened objective." }],
  }));
  const documented = await state();
  assert.deepEqual(documented.terms.after, [prerequisite.contractId]);
  assert.deepEqual(documented.terms.gates, ["reviewed"]);

  accepted(await kei.amend({ after: [], gates: [] }));
  const cleared = await state();
  assert.deepEqual(cleared.terms.after, []);
  assert.deepEqual(cleared.terms.gates, []);
});

test("CLI amend accepts paired --old/--new flags and JSON edits array on stdin", async () => {
  const repository = makeGitRepository();
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const repo = await Repo.at(repository.path);
  const bound = await Keis.of(repo).bind({ terms: sampleDocument(), target: null, gates: [] });
  assert.equal(bound.kind, "accepted");
  const id = bound.contractId;
  const runtime = { cwd: repository.path, environment: process.env };

  const flagged = await runCli(
    ["amend", id, "--old", "# Current", "--new", "# Flagged Title", "--old", "src/**", "--new", "app/**"],
    runtime,
  );
  assert.equal(flagged.exit, 0, flagged.stderr);
  assert.match(flagged.stdout, /changed title, region/u);

  const piped = await runCli(
    ["amend", id, "-"],
    {
      ...runtime,
      readStdin: async () =>
        JSON.stringify([
          { old: "design\n", new: "piped design\n" },
          { old: "\n\n## Notes\nfirst\n", new: "" },
        ]),
    },
  );
  assert.equal(piped.exit, 0, piped.stderr);
  assert.match(piped.stdout, /changed design, notes/u);

  const state = await Keis.of(await Repo.at(repository.path)).kei(id).state();
  assert.ok(state !== null);
  assert.match(state.terms.document.bytes, /^# Flagged Title\n/u);
  assert.match(state.terms.document.bytes, /piped design/u);
  assert.doesNotMatch(state.terms.document.bytes, /## Notes/u);

  const badJson = await runCli(["amend", id, "-"], { ...runtime, readStdin: async () => "not json" });
  assert.equal(badJson.exit, 64);
  const emptyArray = await runCli(["amend", id, "-"], { ...runtime, readStdin: async () => "[]" });
  assert.equal(emptyArray.exit, 64);

  const reformatOnly = await runCli(["amend", id, "--old", "~~~\napp/**\n~~~", "--new", "- app/**"], runtime);
  assert.equal(reformatOnly.exit, 0, reformatOnly.stderr);
  assert.match(reformatOnly.stdout, /changed document/u);
});
