import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { prepareAmendDocument } from "../src/document/amend.js";
import { decodeContractDocument } from "../src/document/decode.js";
import { renderContractBody } from "../src/document/render.js";
import type { ContractBody as ContractBodyValue } from "../src/document/types.js";
import { Keis, KeiyakuError, Repo } from "../src/index.js";
import { makeGitRepository } from "./support/git.js";

const body: ContractBodyValue = {
  title: "Current",
  context: "current\n",
  objective: "objective\n",
  design: "design\n",
  region: ["src/**"],
  criteria: [
    { title: "Keep", body: "before\n" },
    { title: "Drop", body: "remove\n" },
  ],
  verification: [{ executor: "bash", script: "true" }],
  extensions: [{ title: "Notes", content: "first\n" }],
};

function applyAmendOperations(source: string, current: ContractBodyValue) {
  const document = decodeContractDocument(renderContractBody(current));
  return decodeContractDocument(prepareAmendDocument(source)(document).document);
}

test("amend H2 operations form one complete body replacement", () => {
  const amended = applyAmendOperations(
    [
      "## Append: Context",
      "more",
      "",
      "## Replace: Region",
      "~~~",
      "lib/**",
      "~~~",
      "",
      "## Replace: Criteria",
      "### Keep",
      "before",
      "",
      "### Added",
      "added",
      "",
      "## Append: Notes",
      "second",
      "",
      "## Replace: Verification",
      "```zsh timeout=5m",
      "print ok",
      "```",
      "",
    ].join("\n"),
    body,
  );

  assert.equal(amended.context.trim(), "current\n\nmore");
  assert.deepEqual(amended.region, ["lib/**"]);
  assert.deepEqual(
    amended.criteria.map(({ title, body }) => ({ title, body: body.trim() })),
    [
      { title: "Keep", body: "before" },
      { title: "Added", body: "added" },
    ],
  );
  assert.deepEqual(amended.verification, [{ executor: "zsh", script: "print ok", timeoutMs: 300_000 }]);
  assert.deepEqual(
    amended.extensions.map(({ title, content }) => ({ title, content: content.trim() })),
    [{ title: "Notes", content: "first\n\nsecond" }],
  );
});

test("Region amendments extend canonical patterns in order or replace them", () => {
  const existing = { ...body, region: ["src/**", "dir/**", "src/**"] };
  const appended = applyAmendOperations("## Append: Region\n- dir/\n- lib/\n- lib/**\n", existing);
  assert.deepEqual(appended.region, ["src/**", "dir/**", "lib/**"]);
  const added = applyAmendOperations("## Add: Region\n~~~\nlib/\nnew/\nnew/**\n~~~\n", appended);
  assert.deepEqual(added.region, ["src/**", "dir/**", "lib/**", "new/**"]);
  for (const heading of ["Replace: Region", "Region"]) {
    assert.deepEqual(applyAmendOperations(`## ${heading}\nnew/\n`, added).region, ["new/**"]);
  }
  for (const kind of ["Append", "Add"]) {
    assert.throws(() => prepareAmendDocument(`## ${kind}: Region\na\n## ${kind}: Region\nb\n`), {
      message: `duplicate amend operation '${kind}:Region'`,
    });
    assert.throws(() => applyAmendOperations(`## ${kind}: Region\n`, body), KeiyakuError);
  }
});

test("unsupported built-in operations and unknown extensions report their own refusal", () => {
  for (const target of ["Context", "Objective", "Design", "Region", "Criteria", "Verification"]) {
    for (const kind of ["Update", "Remove"]) {
      assert.throws(() => applyAmendOperations(`## ${kind}: ${target}\n`, body), {
        message: `${kind} does not support ${target}`,
      });
    }
    assert.throws(() => applyAmendOperations(`## Update: ${target}\ncontent\n`, body), {
      message: `Update does not support ${target}`,
    });
  }
  for (const kind of ["Update", "Remove"]) {
    assert.throws(() => applyAmendOperations(`## ${kind}: Missing\n`, body), {
      message: "unknown extension 'Missing'",
    });
  }
});

test("amend requires a timeout for new Verification declarations", () => {
  const current = decodeContractDocument(renderContractBody(body));
  assert.throws(
    () => prepareAmendDocument("## Replace: Verification\n~~~bash\ntrue\n~~~\n")(current),
    /must specify timeout=<duration>/,
  );
});

test("amend keeps criteria and extension collections coherent across ordered mutations", () => {
  const collectionBody: ContractBodyValue = {
    ...body,
    extensions: [...body.extensions, { title: "Archive", content: "archive\n" }],
  };
  const amended = applyAmendOperations(
    [
      "## Replace: Criteria",
      "### Replaced",
      "replacement",
      "",
      "## Append: Criteria",
      "### Appended",
      "appended",
      "",
      "## Add: Criteria",
      "### Added",
      "added",
      "",
      "## Remove: Notes",
      "",
      "## Update: Archive",
      "updated archive",
      "",
      "## Add: Extra",
      "first extra",
      "",
      "## Append: Extra",
      "second extra",
      "",
      "## Update: Extra",
      "updated extra",
      "",
      "## Replace: Extra",
      "replaced extra",
      "",
      "## Remove: Extra",
      "",
    ].join("\n"),
    collectionBody,
  );

  assert.deepEqual(
    amended.criteria.map(({ title, body }) => ({ title, body: body.trim() })),
    [
      { title: "Replaced", body: "replacement" },
      { title: "Appended", body: "appended" },
      { title: "Added", body: "added" },
    ],
  );
  assert.deepEqual(
    amended.extensions.map(({ title, content }) => ({ title, content: content.trim() })),
    [{ title: "Archive", content: "updated archive" }],
  );
});

test("Criteria amendments preserve H3 boundaries and caller-context diagnostics", () => {
  const current = decodeContractDocument(renderContractBody(body));
  const source =
    "## Replace: Criteria\n### Nested bytes\nline\r\n> quote\r\n#### detail\r\n~~~\r\nfenced\r\n~~~\r\ntail\n\n### Last\nlast\n";
  const result = decodeContractDocument(prepareAmendDocument(source)(current).document);
  assert.deepEqual(result.criteria, [
    { title: "Nested bytes", body: "\nline\r\n> quote\r\n#### detail\r\n~~~\r\nfenced\r\n~~~\r\ntail\n\n" },
    { title: "Last", body: "\nlast\n\n" },
  ]);
  assert.throws(() => prepareAmendDocument("## Criteria\nflat\n")(current), {
    name: "KeiyakuError",
    category: "invalid-input",
    message: "Criteria operation must contain one or more H3 entries",
  });

});

test("prepared amendments refuse duplicates before application and preserve untouched bytes", () => {
  assert.throws(() => prepareAmendDocument("## Append: Context\nfirst\n## Append: Context\nsecond\n"), {
    name: "KeiyakuError",
    category: "invalid-input",
    message: "duplicate amend operation 'Append:Context'",
  });
  assert.doesNotThrow(() =>
    prepareAmendDocument("# Optional amendment title\n\n## Append: Context\nfirst\n\n## Append: context\nsecond\n"),
  );
  const current = decodeContractDocument(renderContractBody(body).replace("current\n", "current  \r\n"));
  assert.match(current.document.bytes, /current  \r\n/u);
  const prepared = prepareAmendDocument("## Append: Criteria\n### Added\nadded\n");
  const amended = prepared(current);
  assert.deepEqual([...amended.changedSections], ["criteria"]);
  const start = current.document.bytes.indexOf("## Criteria");
  const end = current.document.bytes.indexOf("## Verification");
  assert.equal(amended.document.slice(0, start), current.document.bytes.slice(0, start));
  assert.equal(amended.document.slice(amended.document.indexOf("## Verification")), current.document.bytes.slice(end));
  assert.deepEqual(prepared(current), amended);
});

test("duplicate amendments declare invalid input before Git observation", async () => {
  const repository = makeGitRepository();
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const log = join(repository.path, "git-observations");
  const previousTrace = process.env.GIT_TRACE;
  // Git's own trace works with the native executable on every platform, unlike a POSIX shell shim.
  process.env.GIT_TRACE = log;
  try {
    const repo = await Repo.at(repository.path);
    const before = readFileSync(log, "utf8");
    assert.match(before, /worktree list/u, "repository discovery proves Git observation tracing is active");
    const contract = Keis.of(repo).kei("kei/missing" as never);
    await assert.rejects(
      () => contract.amend({ edits: "## Append: Context\nfirst\n## Append: Context\nsecond\n" }),
      (error: unknown) => {
        assert.ok(error instanceof KeiyakuError);
        assert.equal(error.category, "invalid-input");
        assert.equal(error.message, "duplicate amend operation 'Append:Context'");
        return true;
      },
    );
    assert.equal(readFileSync(log, "utf8"), before, "invalid amendment input performs no Git observation");
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previousTrace;
  }
});
