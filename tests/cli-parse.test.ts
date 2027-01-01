import assert from "node:assert/strict";
import test from "node:test";
import { CliUsageError, parseArgv, type ParsedCommand } from "../src/cli/parse.js";

function command(argv: readonly string[]): ParsedCommand {
  const parsed = parseArgv(argv);
  assert.ok("command" in parsed);
  return parsed.command;
}

function refuses(cases: readonly (readonly [readonly string[], RegExp])[]): void {
  for (const [argv, diagnostic] of cases) {
    assert.throws(() => parseArgv(argv), (error: unknown) => error instanceof CliUsageError && diagnostic.test(error.message), JSON.stringify(argv));
  }
}

test("global coordinates may surround a verb, but are not its execution directory", () => {
  assert.deepEqual(parseArgv(["--repo=../delivery", "status", "kei/example", "-C", "/repo/caller"]), {
    cwd: "/repo/caller",
    repo: "../delivery",
    command: { name: "status", input: { selector: "kei/example" }, output: "text" },
  });
  assert.deepEqual(command(["spawn", "worker", "--contract", "kei/example", "--workdir", "work", "body"]), {
    name: "spawn",
    input: { akumaName: "worker", contract: "kei/example", workdir: "work" },
    acquire: { prompt: { kind: "argument", value: "body" } },
    output: "text",
  });
});

test("valid repository overrides parse for Repo and World selections", () => {
  for (const argv of [["wait", "@worker", "kei/example"], ["wait", "@worker"], ["ls", "debt/"], ["spawn", "worker"]]) {
    assert.deepEqual(parseArgv([...argv, "--repo", "/repo"]), { repo: "/repo", command: command(argv) });
  }
  refuses([
    [["wait", "@worker", "--repo", " "], /--repo requires a path/u],
    [["wait", "@worker", "--repo", "broken\0path"], /--repo requires a path/u],
  ]);
});

test("ls takes one explicit catalogue and instance filters", () => {
  for (const [raw, selector] of [
    ["kei", "kei/"], ["debt", "debt/"], ["aku", "aku/"],
    ["aku/worker/", "aku/worker"], ["names/", "names"],
  ] as const) assert.deepEqual(command(["ls", raw]), { name: "ls", input: { selector }, output: "text" });
  for (const lifecycle of ["active", "settled", "all"]) {
    assert.deepEqual(command(["ls", "aku", "--mine", `--${lifecycle}`]), {
      name: "ls", input: { selector: "aku/", mine: true, lifecycle }, output: "text",
    });
    refuses([[["ls", "names/", `--${lifecycle}`], /not valid with the Akuma-name catalogue/u]]);
  }
  refuses([
    [["ls"], /ls requires a selector \(kei, debt, aku, aku\/<name>, or names\)/u],
    [["ls", "--mine"], /ls requires a selector/u],
    [["ls", "a", "b"], /^ls accepts at most one selector$/u],
    [["ls", "aku", "--active", "--settled"], /mutually exclusive/u],
    [["ls", "aku", "--active", "--all"], /mutually exclusive/u],
    [["ls", "aku", "--settled", "--all"], /mutually exclusive/u],
    [["ls", "names", "--mine"], /not valid with the Akuma-name catalogue/u],
  ]);
});

test("option matrices preserve supplied, cleared, nested, and alias forms", () => {
  assert.deepEqual(command(["bind", "--after", "kei/one", "--after", "kei/two", "--gates=reviewed, strict", "-"]), {
    name: "bind",
    output: "text",
    input: { after: ["kei/one", "kei/two"], gates: ["reviewed", "strict"] },
    acquire: { markdown: true },
  });
  assert.deepEqual(command(["bind", "--fork-of", "kei/source", "--debt", "debt/item", "--no-target", "--gates", ""]), {
    name: "bind",
    output: "text",
    input: { forkOf: "kei/source", debt: "debt/item", target: null, gates: [] },
  });
  const selector = "kei/example";
  const reason = "  Clarify terms  ";
  for (const [argv, fields] of [
    [["--after", "kei/pre", "--target", "main"], { after: ["kei/pre"], target: "main" }],
    [["--clear-after", "--gates", "", "--no-target"], { after: [], gates: [], target: null }],
    [
      ["--old", "--repo", "--new", "", "--old", "-h", "--new", "-"],
      {
        edits: [
          { oldText: "--repo", newText: "" },
          { oldText: "-h", newText: "-" },
        ],
      },
    ],
  ] as const)
    assert.deepEqual(command(["amend", selector, "--reason", reason, ...argv]), {
      name: "amend",
      input: { selector, reason, ...fields },
      output: "text",
    });
  assert.deepEqual(command(["amend", selector, "--reason", reason, "-"]), {
    name: "amend",
    input: { selector, reason },
    acquire: { edits: true },
    output: "text",
  });

  assert.deepEqual(command(["abandon", selector, "--reason", "  Superseded  "]), {
    name: "abandon",
    input: { selector, reason: "  Superseded  " },
    output: "text",
  });
  assert.deepEqual(command(["review", "--satisfied", "--summary", "  keep  "]), {
    name: "review",
    input: { verdict: "satisfied", summary: "  keep  " },
    output: "text",
  });
  assert.deepEqual(command(["review", "--unsatisfied", "-"]), {
    name: "review",
    input: { verdict: "unsatisfied" },
    acquire: { summary: true },
    output: "text",
  });
  assert.deepEqual(command(["debt", "add", "Title", "--body", "", "--needs", "debt/a, kei/b"]), {
    name: "debt.add",
    input: { title: "Title", body: "", needs: ["debt/a", "kei/b"] },
    output: "text",
  });
  assert.deepEqual(command(["debt", "update", "debt/a", "--needs", "kei/b, debt/c"]), {
    name: "debt.update",
    input: { debt: "debt/a", needs: ["kei/b", "debt/c"] },
    output: "text",
  });
  assert.deepEqual(command(["debt", "add", "Title", "--body=-"]), {
    name: "debt.add",
    input: { title: "Title" },
    acquire: { body: true },
    output: "text",
  });

  assert.deepEqual(command(["verify"]), { name: "verify", input: { includeDirty: false }, output: "text" });
  assert.deepEqual(command(["verify", "kei/example", "--index", "2", "--include-dirty", "--json"]), {
    name: "verify",
    input: { selector: "kei/example", index: 2, includeDirty: true },
    output: "json",
  });
  assert.deepEqual(command(["deliver"]), {
    name: "deliver",
    input: { includeDirty: false, materializeConflict: false, overwrite: false },
    output: "text",
  });
  assert.deepEqual(command(["deliver", "kei/example", "--dry-run", "--include-dirty"]), {
    name: "deliver",
    input: { selector: "kei/example", includeDirty: true, dryRun: true },
    output: "text",
  });

  for (const alias of ["scout", "@scout"])
    assert.deepEqual(command(["spawn", "worker", "--alias", alias, "--", "--workdir"]), {
      name: "spawn",
      input: { akumaName: "worker", alias: "@scout" },
      acquire: { prompt: { kind: "argument", value: "--workdir" } },
      output: "text",
    });
  assert.deepEqual(command(["fork", "@worker", "--at", "turn/1", "--bare"]), {
    name: "fork",
    input: { selector: "@worker", at: "turn/1", bare: true },
    output: "text",
  });
  for (const [flags, fields] of [
    [[], {}],
    [["--wait", "0ms"], { wait: "0ms" }],
  ] as const)
    assert.deepEqual(command(["tell", "@worker", ...flags, "continue"]), {
      name: "tell",
      input: { selector: "@worker", ...fields },
      acquire: { prompt: { kind: "argument", value: "continue" } },
      output: "text",
    });
  assert.deepEqual(command(["wait", "kei/example", "aku/work*/12*", "--duration", "5m"]), {
    name: "wait",
    input: { selectors: ["kei/example", "aku/work*/12*"], duration: "5m" },
    output: "text",
  });
  assert.deepEqual(command(["kill", "aku/work*/12*"]), {
    name: "kill",
    input: { selector: "aku/work*/12*" },
    output: "text",
  });
  assert.deepEqual(command(["surveil", "aku/worker/1234abcd", "--json"]), {
    name: "surveil",
    input: { selector: "aku/worker/1234abcd" },
    output: "json",
  });
  assert.deepEqual(command(["unsurveil", "@worker"]), {
    name: "surveil",
    input: { selector: "@worker", off: true },
    output: "text",
  });

  for (const name of ["show", "status"] as const)
    assert.deepEqual(command([name]), { name, input: {}, output: "text" });
  assert.deepEqual(command(["region", "--shared", "--json"]), {
    name: "region",
    input: { shared: true },
    output: "json",
  });
  for (const argv of [
    ["history", "2", "--full"],
    ["history", "kei/example", "--before", "4", "--limit", "2"],
    ["history", "@worker", "--since", "2", "--full"],
    ["history", "@worker", "--id", "turn/3"],
    ["history", "@worker", "--answer"],
  ])
    assert.doesNotThrow(() => command(argv), argv.join(" "));
});

test("malformed option matrix refuses before operation", () => {
  refuses([
    [["bind", "--target", "main", "--no-target", "-"], /mutually exclusive/u],
    [["amend", "--reason", "Retarget", "--target", "main", "--no-target"], /mutually exclusive/u],
  ]);
  for (const value of ["0", "-1", "01", "1e2", "9007199254740992"]) assert.throws(() => command(["verify", "--index", value]), CliUsageError, value);
  for (const options of [["--overwrite"], ["--materialize-conflict"], ["--message", "unused"]])
    refuses([[["deliver", "--dry-run", ...options], /not valid with --dry-run/u]]);
  refuses([
    [["ls", "aku", "--caller", "test:root"], /not valid for ls/u],
    [["status", "--repo"], /--repo requires a path/u],
    [["--repo", "/one", "status", "--repo", "/two"], /--repo may appear only once/u],
    [["spawn", "worker", "--workdir", "one", "--workdir", "two"], /duplicate option: --workdir/u],
    [["tell", "@worker", "--workdir", "work", "body"], /option --workdir is not valid for tell/u],
    [["fork", "@worker", "--at", "turn/1", "--workdir", "work"], /option --workdir is not valid for fork/u],
    [["bind", "--gates", "strict,,default", "-"], /comma-separated names/u],
    [["bind", "--gates", "--json", "-"], /--gates requires a value/u],
    [["bind", "--no-target=true", "-"], /does not take a value/u],
    [["bind", "--clear-after", "-"], /not valid for bind/u],
    [["amend", "--after", "kei/pre"], /amend requires --reason <text>/u],
    [["amend", "--reason", " \t", "--no-target"], /--reason requires a nonblank value/u],
    [["amend", "--reason", "Just checking"], /amend requires a document edit, target, gates, or prerequisites/u],
    [["amend", "--reason", "Replace prerequisite", "--after", "kei/pre", "--clear-after"], /mutually exclusive/u],
    [["amend", "--reason", "Edit", "--old", "a"], /must be paired/u],
    [["amend", "--reason", "Edit", "--old", "", "--new", "b"], /nonempty/u],
    [["amend", "--reason", "Edit", "--old", "a", "--new", "b", "-"], /cannot be combined/u],
    [["abandon", "--reason", " \t"], /--reason requires a nonblank value/u],
    [["abandon", "--note", "legacy"], /--note is not valid for abandon/u],
    [["review", "--satisfied"], /requires exactly one of --summary/u],
    [["review", "--satisfied", "--summary", "ok", "-"], /requires exactly one of --summary/u],
    [["review", "--satisfied", "--summary", " \t"], /--summary requires a nonblank value/u],
    [["spawn", "worker", "ok", "-"], /accepts either a prompt argument or stdin, not both/u],
    [["tell", "@worker"], /requires a prompt/u],
    [["tell", "@worker", " \u00a0"], /tell requires a nonblank value/u],
    [["debt", "add"], /debt add requires either TITLE or '-' input/u],
    [["debt", "add", "Title", "-"], /debt add requires either TITLE or '-' input/u],
    [["debt", "update", "debt/a", "--body", "x", "--old", "a", "--new", "b"], /cannot be combined/u],
    [["bind", "--after", "kei/pre", "--after", " ", "-"], /--after requires a nonblank value/u],
    [["debt", "add", "Title", "--priority", "4"], /--priority requires 0, 1, 2, or 3/u],
    [["verify", "-"], /verify reads no stdin/u],
    [["verify", "--dry-run"], /not valid for verify/u],
    [["verify", "--index", "1", "--index", "2"], /duplicate option/u],
    [["verify", "kei/one", "kei/two"], /at most one contract/u],
    [["kill", "kei/example", "@worker"], /kill accepts one Akuma selector/u],
    [["unsurveil", "@one", "@two"], /accepts one/u],
    [["wait"], /requires at least one Contract or Akuma selector/u],
    [["spawn", "worker", "--wait", "1s"], /not valid for spawn/u],
    [["tell", "@worker", "--wait"], /requires a value/u],
    [["show", "kei/one", "kei/two"], /at most one selector/u],
    [["show", "-"], /show reads no stdin/u],
    [["region", "kei/one", "--path", "src/**"], /--path cannot combine with a contract/u],
    [["region", "kei/one", "--shared"], /--shared cannot combine with a contract/u],
    [["region", "--shared", "--path", "src/**"], /--shared cannot combine with --path/u],
    [["history", "@worker", "--id", "bad", "--limit", "0"], /--id cannot be combined/u],
    [["history", "@worker", "--answer", "--limit", "4"], /cannot be combined/u],
    [["history", "kei/example", "--answer"], /requires an Akuma/u],
    [["history", "kei/example", "--full"], /requires an exact historyId/u],
    [["history", "@worker", "--id", "3", "--full"], /exact Akuma historyId/u],
    [["history", "@worker", "--answer", "--full"], /cannot be combined with --answer/u],
  ]);
});
