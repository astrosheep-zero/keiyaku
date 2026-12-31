import assert from "node:assert/strict";
import test from "node:test";
import { assertExplicitRepoUse, CliUsageError, parseArgv, type ParsedCommand } from "../src/cli/parse.js";

function command(argv: readonly string[]): ParsedCommand {
  const parsed = parseArgv(argv);
  assert.ok("command" in parsed);
  return parsed.command;
}

type Refusal = readonly [argv: readonly string[], diagnostic: RegExp];

function assertRefusals(cases: readonly Refusal[]): void {
  for (const [argv, diagnostic] of cases) {
    assert.throws(
      () => parseArgv(argv),
      (error: unknown) => error instanceof CliUsageError && diagnostic.test(error.message),
      JSON.stringify(argv),
    );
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
  assertRefusals([
    [["status", "--repo"], /--repo requires a path/u],
    [["--repo", "/one", "status", "--repo", "/two"], /--repo may appear only once/u],
    [["spawn", "worker", "--workdir", "one", "--workdir", "two"], /duplicate option: --workdir/u],
    [["tell", "@worker", "--workdir", "work", "body"], /option --workdir is not valid for tell/u],
    [["fork", "@worker", "--at", "turn/1", "--workdir", "work"], /option --workdir is not valid for fork/u],
  ]);
});

test("repository overrides apply to repository consumers, including mixed waits", () => {
  for (const argv of [
    ["status", "kei/example"],
    ["wait", "@worker", "kei/example"],
    ["spawn", "worker", "--contract", "kei/example"],
  ]) {
    assert.doesNotThrow(() => assertExplicitRepoUse(command(argv), "/repo"), argv.join(" "));
  }
  for (const argv of [["ls", "debt/"], ["spawn", "worker"], ["wait", "@worker"], ["kill", "@worker"]]) {
    assert.throws(() => assertExplicitRepoUse(command(argv), "/repo"), /--repo has no consumer/u, argv.join(" "));
  }
});

test("catalogue aliases normalize and caller scoping selects entity catalogues", () => {
  const selectors = [
    ["kei/*", "kei/"],
    ["debt", "debt/"],
    ["aku", "aku/"],
    ["aku/*", "aku/*/*"],
    ["aku/worker/", "aku/worker/*"],
  ] as const;
  for (const [raw, selector] of selectors) {
    assert.deepEqual(command(["ls", raw]), { name: "ls", input: { selector }, output: "text" });
  }
  assert.deepEqual(command(["ls", "--mine"]), {
    name: "ls", input: { selector: "aku/*/*", mine: true }, output: "text",
  });
  for (const [raw, selector] of [["kei", "kei/"], ["kei/*", "kei/"], ["debt", "debt/"], ["debt/*", "debt/"]] as const)
    assert.deepEqual(command(["ls", raw, "--mine"]), { name: "ls", input: { selector, mine: true }, output: "text" });
  assert.throws(() => command(["ls", "aku/", "--mine"]), CliUsageError);
});

test("bind and amend distinguish omitted, supplied and cleared terms", () => {
  const binds = [
    [["--after", "kei/one", "--after", "kei/two", "--gates=reviewed, strict", "-"], {
      input: { after: ["kei/one", "kei/two"], gates: ["reviewed", "strict"] },
      acquire: { markdown: true },
    }],
    [["--fork-of", "kei/source", "--debt", "debt/item", "--no-target", "--gates", ""], {
      input: { forkOf: "kei/source", debt: "debt/item", target: null, gates: [] },
    }],
  ] as const;
  for (const [argv, expected] of binds) {
    assert.deepEqual(command(["bind", ...argv]), { name: "bind", output: "text", ...expected });
  }

  const selector = "kei/example";
  const amendments = [
    [[], {}],
    [["--after", "kei/pre", "--target", "main"], { after: ["kei/pre"], target: "main" }],
    [["--clear-after", "--gates", "", "--no-target"], { after: [], gates: [], target: null }],
    [["--old", "--repo", "--new", "", "--old", "-h", "--new", "-"], {
      edits: [{ old: "--repo", new: "" }, { old: "-h", new: "-" }],
    }],
  ] as const;
  for (const [argv, fields] of amendments) {
    assert.deepEqual(command(["amend", selector, ...argv]), {
      name: "amend", input: { selector, ...fields }, output: "text",
    });
  }
  assert.deepEqual(command(["amend", selector, "-"]), {
    name: "amend", input: { selector }, acquire: { edits: true }, output: "text",
  });

  for (const verb of ["bind", "amend"]) {
    const source = verb === "bind" ? ["-"] : [selector];
    assertRefusals([[[verb, "--target", "main", "--no-target", ...source], /mutually exclusive/u]]);
  }
  assertRefusals([
    [["bind", "--gates", "strict,,default", "-"], /comma-separated names/u],
    [["bind", "--gates", "--json", "-"], /--gates requires a value/u],
    [["bind", "--no-target=true", "-"], /does not take a value/u],
    [["bind", "--clear-after", "-"], /not valid for bind/u],
    [["amend", "--after", "kei/pre", "--clear-after"], /mutually exclusive/u],
    [["amend", "--old", "a"], /must be paired/u],
    [["amend", "--old", "", "--new", "b"], /nonempty/u],
    [["amend", "--old", "a", "--new", "b", "-"], /cannot be combined/u],
  ]);
});

test("input acquisition rejects missing, conflicting and blank sources before operation", () => {
  assertRefusals([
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
  ]);
  assert.deepEqual(command(["review", "--satisfied", "--summary", "  keep  "]), {
    name: "review", input: { verdict: "satisfied", summary: "  keep  " }, output: "text",
  });
  assert.deepEqual(command(["review", "--unsatisfied", "-"]), {
    name: "review", input: { verdict: "unsatisfied" }, acquire: { summary: true }, output: "text",
  });
  assert.deepEqual(command(["debt", "add", "Title", "--body", "", "--needs", "debt/a, debt/b"]), {
    name: "debt.add", input: { title: "Title", body: "", needs: ["debt/a", "debt/b"] }, output: "text",
  });
  assert.deepEqual(command(["debt", "add", "Title", "--body=-"]), {
    name: "debt.add", input: { title: "Title" }, acquire: { body: true }, output: "text",
  });
  assertRefusals([[["debt", "add", "Title", "--priority", "4"], /--priority requires 0, 1, 2, or 3/u]]);
});

test("verify captures a check index; delivery preview refuses mutation-only options", () => {
  assert.deepEqual(command(["verify"]), { name: "verify", input: { includeDirty: false }, output: "text" });
  assert.deepEqual(command(["verify", "kei/example", "--index", "2", "--include-dirty", "--json"]), {
    name: "verify", input: { selector: "kei/example", index: 2, includeDirty: true }, output: "json",
  });
  assert.deepEqual(command(["deliver"]), {
    name: "deliver",
    input: { includeDirty: false, materializeConflict: false, overwrite: false },
    output: "text",
  });
  assert.deepEqual(command(["deliver", "kei/example", "--dry-run", "--include-dirty"]), {
    name: "deliver", input: { selector: "kei/example", includeDirty: true, dryRun: true }, output: "text",
  });
  for (const value of ["0", "-1", "01", "1e2", "9007199254740992"]) {
    assert.throws(() => command(["verify", "--index", value]), CliUsageError, value);
  }
  for (const options of [["--overwrite"], ["--materialize-conflict"], ["--message", "unused"]]) {
    assertRefusals([[["deliver", "--dry-run", ...options], /not valid with --dry-run/u]]);
  }
  assertRefusals([
    [["verify", "-"], /verify reads no stdin/u],
    [["verify", "--dry-run"], /not valid for verify/u],
    [["verify", "--index", "1", "--index", "2"], /duplicate option/u],
    [["verify", "kei/one", "kei/two"], /at most one contract/u],
  ]);
});

test("Akuma inputs preserve aliases, literal prompts, and optional observation bounds", () => {
  for (const alias of ["scout", "@scout"]) {
    assert.deepEqual(command(["spawn", "worker", "--alias", alias, "--", "--workdir"]), {
      name: "spawn",
      input: { akumaName: "worker", alias: "@scout" },
      acquire: { prompt: { kind: "argument", value: "--workdir" } },
      output: "text",
    });
  }
  assert.deepEqual(command(["fork", "@worker", "--at", "turn/1", "--bare"]), {
    name: "fork", input: { selector: "@worker", at: "turn/1", bare: true }, output: "text",
  });
  for (const [flags, fields] of [[[], {}], [["--wait", "0ms"], { wait: "0ms" }]] as const) {
    assert.deepEqual(command(["tell", "@worker", ...flags, "continue"]), {
      name: "tell",
      input: { selector: "@worker", ...fields },
      acquire: { prompt: { kind: "argument", value: "continue" } },
      output: "text",
    });
  }
  assert.deepEqual(command(["wait", "kei/example", "aku/work*/12*", "--duration", "5m"]), {
    name: "wait", input: { selectors: ["kei/example", "aku/work*/12*"], duration: "5m" }, output: "text",
  });
  assert.deepEqual(command(["kill", "aku/work*/12*"]), {
    name: "kill", input: { selector: "aku/work*/12*" }, output: "text",
  });
  assert.deepEqual(command(["surveil", "aku/worker/1234abcd", "--json"]), {
    name: "surveil", input: { selector: "aku/worker/1234abcd" }, output: "json",
  });
  assert.deepEqual(command(["unsurveil", "@worker"]), {
    name: "surveil", input: { selector: "@worker", off: true }, output: "text",
  });
  assertRefusals([
    [["kill", "kei/example", "@worker"], /kill accepts one Akuma selector/u],
    [["unsurveil", "@one", "@two"], /accepts one/u],
    [["wait"], /requires at least one Contract or Akuma selector/u],
    [["spawn", "worker", "--wait", "1s"], /not valid for spawn/u],
    [["tell", "@worker", "--wait"], /requires a value/u],
  ]);
});

test("addressed reads preserve context and refuse plural or incompatible selectors", () => {
  for (const name of ["show", "status"] as const) {
    assert.deepEqual(command([name]), { name, input: {}, output: "text" });
  }
  assert.deepEqual(command(["region", "--shared", "--json"]), {
    name: "region", input: { shared: true }, output: "json",
  });
  for (const argv of [
    ["history", "2", "--full"],
    ["history", "kei/example", "--before", "4", "--limit", "2"],
    ["history", "@worker", "--since", "2"],
    ["history", "@worker", "--id", "turn/3"],
    ["history", "@worker", "--answer"],
  ]) {
    assert.doesNotThrow(() => command(argv), argv.join(" "));
  }
  assertRefusals([
    [["show", "kei/one", "kei/two"], /at most one selector/u],
    [["show", "-"], /show reads no stdin/u],
    [["region", "kei/one", "--path", "src/**"], /--path cannot combine with a contract/u],
    [["region", "kei/one", "--shared"], /--shared cannot combine with a contract/u],
    [["region", "--shared", "--path", "src/**"], /--shared cannot combine with --path/u],
    [["history", "@worker", "--id", "bad", "--limit", "0"], /--id cannot be combined/u],
    [["history", "@worker", "--answer", "--limit", "4"], /cannot be combined/u],
    [["history", "kei/example", "--answer"], /requires an Akuma/u],
    [["history", "kei/example", "--full"], /requires an exact historyId/u],
  ]);
});
