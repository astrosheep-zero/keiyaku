import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { prepareAmendDocument, type DocumentEdit } from "../src/document/amend.js";
import { decodeContractDocument } from "../src/document/decode.js";
import { Keis, Repo } from "../src/index.js";
import { runCli } from "./support/cli-fixtures.js";
import { accepted, authoredContract, present, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";

const check = "```bash timeout=5m\ntrue\n```";
const notes = "\n\n## Notes\nfirst";
const source = authoredContract({ Verification: check });

function editDocument(edits: readonly DocumentEdit[], bytes = source) {
  return prepareAmendDocument(edits)(decodeContractDocument(bytes));
}

test("exact replacements run in order across title, core sections, Verification and extensions", () => {
  const result = editDocument([
    { old: "# Current", new: "# Renamed Contract" },
    { old: "### Detail\nBefore.", new: "### Updated\nDraft." },
    { old: "### Updated\nDraft.", new: "### Updated\n- After.\n- Appended." },
    { old: "src/**", new: "lib/**" },
    { old: check, new: "```zsh timeout=5m\nprint ok\n```" },
    { old: notes, new: "\n\n## Notes\nfirst\n\nsecond\n\n## Extra\nextra" },
  ]);
  const amended = result.document;
  assert.equal(amended.title, "Renamed Contract");
  assert.match(amended.intent, /### Updated\n- After\.\n- Appended\.\r\n/u);
  assert.doesNotMatch(amended.intent, /Before\.|Draft\./u);
  assert.deepEqual(amended.region, ["lib/**"]);
  assert.deepEqual(amended.verification, [{ executor: "zsh", script: "print ok", timeoutMs: 300_000 }]);
  assert.deepEqual(amended.extensions.map(({ title, content }) => [title, content.trim()]), [["Notes", "first\n\nsecond"], ["Extra", "extra"]]);
  assert.deepEqual([...result.changedSections], ["title", "intent", "region", "verification", "notes", "extra"]);
});

test("amending optional sections adds or removes them without weakening document validation", () => {
  const verification = `\n\n## Verification\n${check}`;
  const { document: removed, changedSections } = editDocument([{ old: verification, new: "" }, { old: notes, new: "" }]);
  assert.deepEqual(removed.verification, []);
  assert.equal(removed.verificationBody, undefined);
  assert.deepEqual(removed.extensions, []);
  assert.deepEqual([...changedSections], ["verification", "notes"]);
  const recovered = prepareAmendDocument([{ old: "~~~\nsrc/**\n~~~", new: `~~~\nsrc/**\n~~~\n\n## Verification\nNotes beside checks.\n\n${check}\n\nClosing note.` }])(removed).document;
  assert.deepEqual(recovered.verification, [{ executor: "bash", script: "true", timeoutMs: 300_000 }]);
  assert.match(recovered.verificationBody ?? "", /Notes beside checks\./u);

  for (const [old, replacement, message] of [
    ["\n\n## Design\ndesign", "", "contract document is missing ## Design"],
    ["# Current", "#   ", "contract document requires exactly one H1 title"],
    ["# Current", "# One\n\n# Two", "contract document requires exactly one H1 title"],
    ["Before.", "Before.\n\n# Late heading", "contract document requires exactly one H1 title"],
    ["# Current", "stray prose\n# Current", "contract document contains content outside an H1 or H2 section"],
    ["# Current", "# Current\nstray prose", "contract title may not contain content before the first H2 section"],
    ["## Intent\n" + decodeContractDocument(source).intent.trimEnd(), "## Intent\n  ", "contract section 'Intent' is empty"],
    [check, "  \n", "contract section 'Verification' is empty"],
    [notes, "\n\n## Gates\nforbidden", "gates is not a contract Markdown section"],
  ] as const) {
    assert.throws(() => editDocument([{ old, new: replacement }]), { name: "KeiyakuError", category: "invalid-input", message }, replacement);
  }
});

test("amend tolerates untouched legacy checks but requires deadlines on added or edited checks", () => {
  const noDeadline = "```bash\ntrue\n```";
  const legacy = authoredContract({ Verification: noDeadline });
  assert.equal(editDocument([{ old: "design", new: "updated design" }], legacy).document.design.trim(), "updated design");
  assert.throws(() => editDocument([{ old: noDeadline, new: "~~~bash\necho ok\n~~~" }], legacy), /must specify timeout=<duration>/u);
  assert.throws(() => editDocument([{ old: notes, new: `${notes}\n\n## Verification\n${noDeadline}` }], authoredContract()), /must specify timeout=<duration>/u);
});

test("the legacy five-section layout remains editable without migration", () => {
  const legacy = contractMarkdown("Legacy", { Context: "before", Objective: "ship", Design: "old design", Region: "src/**", Criteria: "done" });
  const edited = prepareAmendDocument([{ old: "ship", new: "ship cleanly" }])(decodeContractDocument(legacy, { allowLegacySections: true }));
  assert.deepEqual([...edited.changedSections], ["objective"]);
  assert.equal(edited.document.intent.trim(), "ship cleanly");
});

test("edits refuse missing, ambiguous, empty, identical or cancelling replacements and preserve untouched bytes", () => {
  const current = decodeContractDocument(source);
  const amended = editDocument([{ old: "## Design\ndesign", new: "## Design\nupdated design" }]);
  assert.deepEqual([...amended.changedSections], ["design"]);
  assert.equal(amended.document.document.bytes, source.replace("## Design\ndesign", "## Design\nupdated design"));
  const [intent, , ...unchanged] = current.segments;
  assert.deepEqual(amended.document.segments.filter((segment) => current.segments.includes(segment)), [intent, ...unchanged]);

  assert.throws(() => prepareAmendDocument([]), /at least one edit/u);
  for (const [old, replacement, diagnostic] of [
    ["", "x", /old string must be nonempty/u],
    ["design", "design", /identical/u],
    ["not present", "x", /did not match/u],
    ["\n", " ", /matched multiple times/u],
  ] as const) {
    assert.throws(() => editDocument([{ old, new: replacement }]), diagnostic);
  }
  assert.throws(() => editDocument([{ old: "design", new: "temp" }, { old: "temp", new: "design" }]), /produced no change/u);
});

test("malformed amend edits declare invalid input before Git observation", async () => {
  const repository = repositoryWithMain();
  const log = join(repository.path, "git-observations");
  const previousTrace = process.env.GIT_TRACE;
  process.env.GIT_TRACE = log;
  try {
    const contracts = Keis.of(await Repo.at(repository.path));
    const before = readFileSync(log, "utf8");
    assert.match(before, /worktree list/u, "repository discovery proves Git tracing is active");
    await assert.rejects(
      () => contracts.kei("kei/missing" as never).amend({ edits: [{ old: "same", new: "same" }] }),
      { name: "KeiyakuError", category: "invalid-input", message: /identical/u },
    );
    assert.equal(readFileSync(log, "utf8"), before, "invalid edits perform no Git observation");
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previousTrace;
  }
});

test("an empty amendment is inert, CLI document edits preserve omitted terms, and explicit empties clear them", async () => {
  const repository = repositoryWithMain();
  const contracts = Keis.of(await Repo.at(repository.path));
  const prerequisite = accepted(await contracts.bind({ terms: authoredContract(), target: null, gates: [] }));
  const { kei, contractId } = accepted(await contracts.bind({
    terms: source, target: null, gates: ["reviewed"], after: [prerequisite.contractId],
  }));
  const state = async () => present(await kei.state());
  const before = await state();
  assert.deepEqual(await kei.amend({}), { kind: "accepted", contractId });
  const unchanged = await state();
  assert.equal(unchanged.head, before.head, "no journal entry for unchanged terms");
  assert.deepEqual(unchanged.terms, before.terms);

  async function cli(args: readonly string[], stdin?: string) {
    return runCli(["amend", contractId, ...args], {
      cwd: repository.path,
      environment: process.env,
      ...(stdin === undefined ? {} : { readStdin: async () => stdin }),
    });
  }
  const flagged = await cli(["--old", "# Current", "--new", "# Flagged Title", "--old", "src/**", "--new", "app/**"]);
  assert.equal(flagged.exit, 0, flagged.stderr);
  assert.match(flagged.stdout, /changed title, region/u);
  const piped = await cli(["-"], JSON.stringify([{ old: "## Design\ndesign", new: "## Design\npiped design" }, { old: notes, new: "" }]));
  assert.equal(piped.exit, 0, piped.stderr);
  assert.match(piped.stdout, /changed design, notes/u);
  const { terms } = await state();
  assert.match(terms.document.bytes, /^# Flagged Title\n/u);
  assert.match(terms.document.bytes, /piped design/u);
  assert.doesNotMatch(terms.document.bytes, /## Notes/u);
  assert.deepEqual(terms.after, [prerequisite.contractId]);
  assert.deepEqual(terms.gates, ["reviewed"]);
  for (const invalid of ["not json", "[]"]) assert.equal((await cli(["-"], invalid)).exit, 64);
  const reformat = await cli(["--old", "~~~\napp/**\n~~~", "--new", "- app/**"]);
  assert.equal(reformat.exit, 0, reformat.stderr);
  assert.match(reformat.stdout, /changed document/u);

  accepted(await kei.amend({ after: [], gates: [] }));
  const cleared = await state();
  assert.deepEqual(cleared.terms.after, []);
  assert.deepEqual(cleared.terms.gates, []);
});
