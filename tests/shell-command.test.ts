// Test cases adapted from OpenAI Codex (Apache-2.0; see src/shell-command/LICENSE).
import assert from "node:assert/strict";
import test from "node:test";
import {
  extractBashCommand,
  extractCommandHeadline,
  extractCommandInvocations,
  extractPowershellCommand,
  extractShellCommand,
  parseCommand,
  parseCommandSequence,
  parseCommandString,
  parseShellScript,
  shlexJoin,
  shlexSplit,
  type ParsedCommand,
} from "../src/shell-command/index.js";

const read = (cmd: string, path: string, name = path.split("/").at(-1)!): ParsedCommand => ({
  type: "read",
  cmd,
  path,
  name,
});
const list = (cmd: string, path?: string): ParsedCommand => ({
  type: "list_files",
  cmd,
  ...(path === undefined ? {} : { path }),
});
const search = (cmd: string, query: string, path?: string): ParsedCommand => ({
  type: "search",
  cmd,
  query,
  ...(path === undefined ? {} : { path }),
});
const unknown = (cmd: string): ParsedCommand => ({ type: "unknown", cmd });

const cases: readonly (readonly [string, ParsedCommand])[] = [
  ["git status", unknown("git status")],
  ["git grep -n foo core/src/spawn.rs", search("git grep -n foo core/src/spawn.rs", "foo", "spawn.rs")],
  ["git ls-files --exclude junk core/src", list("git ls-files --exclude junk core/src", "core")],
  ["cat webview/README.md", read("cat webview/README.md", "webview/README.md")],
  ["cat -- -strange-file-name", read("cat -- -strange-file-name", "-strange-file-name")],
  ["head -n 40 file.txt", read("head -n 40 file.txt", "file.txt")],
  ["head -n50 Cargo.toml", read("head -n50 Cargo.toml", "Cargo.toml")],
  ["head README.md", read("head README.md", "README.md")],
  ["tail -n +10 README.md", read("tail -n +10 README.md", "README.md")],
  ["tail -n+10 README.md", read("tail -n+10 README.md", "README.md")],
  ["tail README.md", read("tail README.md", "README.md")],
  ["sed -n '12,20p' Cargo.toml", read("sed -n '12,20p' Cargo.toml", "Cargo.toml")],
  ["sed -n -e 1p -- Cargo.toml", read("sed -n -e 1p -- Cargo.toml", "Cargo.toml")],
  ["sed -Eni.bak 1p Cargo.toml", unknown("sed -Eni.bak 1p Cargo.toml")],
  ["nl -s '  ' README.md", read("nl -s '  ' README.md", "README.md")],
  ["awk '{print $1}' Cargo.toml", read("awk '{print $1}' Cargo.toml", "Cargo.toml")],
  ["less -p intro README.md", read("less -p intro README.md", "README.md")],
  ["more README.md", read("more README.md", "README.md")],
  ["rg -g '*.ts' -C 3 'foo bar' src", search("rg -g '*.ts' -C 3 'foo bar' src", "foo bar", "src")],
  ["rg --colors=never -n foo src", search("rg '--colors=never' -n foo src", "foo", "src")],
  ["rg --files-with-matches TODO src", search("rg --files-with-matches TODO src", "TODO", "src")],
  ["rg --files webview/src", list("rg --files webview/src", "webview")],
  ["ripgrep --files", list("ripgrep --files")],
  ["grep -R src/main.rs -n .", search("grep -R src/main.rs -n .", "src/main.rs", ".")],
  ["egrep -e 'a|b' ./test", search("egrep -e 'a|b' ./test", "a|b", "test")],
  ["find . -name '*.rs'", search("find . -name '*.rs'", "*.rs", ".")],
  ["find src -type f", list("find src -type f", "src")],
  ["fd -d 1 -- -foo repro/scripts", search("fd -d 1 -- -foo repro/scripts", "-foo", "scripts")],
  ["fd -Hemd 1 repro/scripts", search("fd -Hemd 1 repro/scripts", "1", "scripts")],
  ["fdfind -t f src/", list("fdfind -t f src/", "src")],
  ["ls --time-style=long-iso ./dist", list("ls '--time-style=long-iso' ./dist", ".")],
  ["tree -L 2 core/src", list("tree -L 2 core/src", "core")],
];

test("Codex tool recognizers accept literal argv and ignore option values", () => {
  for (const [source, expected] of cases) assert.deepEqual(parseCommand(shlexSplit(source)!), [expected], source);
  const walk = ["python3", "-c", "import glob; print(glob.glob('*.rs'))"];
  assert.deepEqual(parseCommand(walk), [list(shlexJoin(walk))]);
});

test("Bash launchers, setup and formatting pipelines preserve the primary command", () => {
  const cases: readonly (readonly [string, ParsedCommand])[] = [
    ["cd dir && cat foo.txt", read("cat foo.txt", "dir/foo.txt")],
    ["cd -- foo && cd bar && cat ./a.txt", read("cat ./a.txt", "foo/bar/./a.txt")],
    ["sed -n '1,10p' Cargo.toml", read("sed -n '1,10p' Cargo.toml", "Cargo.toml")],
    ["cat foo.ts | nl -ba | sed -n 1,40p", read("cat foo.ts | nl -ba | sed -n 1,40p", "foo.ts")],
    ["rg --files webview/src | sed -n", list("rg --files webview/src", "webview")],
    ["yes | rg --files | head -n 50", list("rg --files")],
    ["rg --files || true", list("rg --files")],
    ["echo setup && true && rg --files", list("rg --files")],
    ["printf 'heading'; cat -- README.md", read("cat -- README.md", "README.md")],
    [
      "# setup\nset -eu\nsource env\nexport A=1\ncd repo\nLANG=C /usr/bin/env X=1 cat README.md",
      read("cat README.md", "repo/README.md"),
    ],
  ];
  for (const [script, expected] of cases) {
    assert.deepEqual(parseCommand(["bash", "-c", script]), [expected], script);
    assert.deepEqual(parseCommand(["/bin/zsh", "-lc", script]), [expected], script);
  }
  assert.deepEqual(parseCommand(["cd", "dir", "&&", "cat", "foo.txt"]), [read("cat foo.txt", "dir/foo.txt")]);
  assert.deepEqual(parseCommand(["sh", "-c", "cat a | tail -n +10"]), [read("cat a", "a")]);
});

test("unknown stages stay observable, while the Codex API collapses and deduplicates", () => {
  const mixed = "cat README.md && git status";
  const launch = ["/bin/zsh", "-lc", mixed];
  assert.deepEqual(parseCommandSequence(launch), [read("cat README.md", "README.md"), unknown("git status")]);
  assert.deepEqual(parseCommand(launch), [unknown(mixed)]);
  const duplicate = "cat a; cat a; cat b; cat a";
  assert.equal(parseShellScript(duplicate).length, 4);
  assert.deepEqual(parseCommandString(duplicate), [read("cat a", "a"), read("cat b", "b"), read("cat a", "a")]);
});

test("script syntax that can change the action remains opaque rather than becoming a read", () => {
  for (const script of [
    "cat a > b",
    "cat a>b",
    "cat <a",
    "cat a <<'EOF'\nb\nEOF",
    "cat a 2>&1",
    "cat a &&",
    "cat a & touch b",
    "cat a |& wc",
    "cat $(echo a)",
    "cat `echo a`",
    'cat "$file"',
    "cat <(echo a)",
    "cat {a,b}",
    "cat *.ts",
    "cat a?",
    "if true; then cat a; fi",
    "(cat a)",
    "cat README.md && sed -n -i.bak 1p secret.txt",
    "cat a | xargs -n 1 perl -pi -e 's/x/y/'",
    "cat a | tee b",
  ]) {
    assert.deepEqual(parseCommand(["bash", "-lc", script]), [unknown(script)], script);
    if (!script.includes("xargs") && !script.includes("tee") && !script.includes("sed -n -i")) {
      assert.deepEqual(parseCommandSequence(["bash", "-lc", script]), [unknown(script)], script);
    }
  }
  assert.deepEqual(parseCommand(["cat", "a", ">", "b"]), [unknown("cat a '>' b")]);
  assert.deepEqual(parseCommandString("cat 'a > b'"), [read("cat 'a > b'", "a > b")]);
  assert.deepEqual(parseCommandString("grep '|' src"), [search("grep '|' src", "|", "src")]);
});

test("PowerShell extraction is case-insensitive and preserves literal Windows file coordinates", () => {
  const shell = String.raw`C:\Program Files\PowerShell\7\pwsh.exe`;
  const script = String.raw`gc -Raw -LiteralPath 'C:\skills and plugins\SKILL.md'`;
  const args = [shell, "-NoProfile", "-NoLogo", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-COMMAND", script];
  assert.deepEqual(extractPowershellCommand(args), { shell, script });
  assert.deepEqual(extractShellCommand(args), { shell, script });
  assert.deepEqual(parseCommand(args), [read(script, "C:/skills and plugins/SKILL.md")]);
  assert.deepEqual(parseCommandString(`"${shell}" -NoProfile -c ${script}`), [
    read(script, "C:/skills and plugins/SKILL.md"),
  ]);
  assert.deepEqual(parseCommand(["powershell.exe", "-c", "type C:/work/README.md"]), [
    read("type C:/work/README.md", "C:/work/README.md"),
  ]);
  assert.deepEqual(parseCommand(["pwsh", "-NoProfile", "-Command", "Write-Host hi"]), [unknown("Write-Host hi")]);
  for (const complex of [
    "Get-Content 'C:/Users/O''Brien/README.md'",
    'Get-Content "$(Get-Location)/README.md"',
    "Get-Content C:/src/*.ts",
    "Get-Content -Encoding UTF8 C:/src/main.ts",
    "Get-Content a -Raw; Write-Host hi",
  ])
    assert.deepEqual(parseCommand(["powershell", "-Command", complex]), [unknown(complex)]);
  assert.equal(extractPowershellCommand(["pwsh", "-File", "script.ps1"]), null);
  assert.deepEqual(extractBashCommand(["/bin/sh", "-lc", "git status"]), { shell: "/bin/sh", script: "git status" });
});

test("headline fallback peels setup from opaque and provider-truncated commands", () => {
  assert.equal(extractCommandHeadline("zsh -lc 'set -eu; cd src && npm run build"), "npm run build");
  assert.equal(
    extractCommandHeadline(`bash -c 'set +x; . env; cd src && grep '"'"'a;b'"'"' index.ts'`),
    "grep 'a;b' index.ts",
  );
  assert.equal(extractCommandHeadline(`bash -lc 'cd work && cat "$FILE" > out || true'`), 'cat "$FILE" > out');
  assert.equal(extractCommandHeadline("cd dir && make 2>&1 || true"), "make 2>&1");
  assert.equal(extractCommandHeadline("cd dir || exit; next"), "cd dir || exit; next");
  assert.equal(extractCommandHeadline("echo 'x || true'"), "echo 'x || true'");
});

test("shlex splits concatenated quoted fragments and round trips literal arguments", () => {
  const words = ["", "plain", "two words", "a'b", 'a"b', "$var", "|", "a\\b", "#tag", "🪶"];
  assert.deepEqual(shlexSplit(shlexJoin(words)), words);
  assert.deepEqual(shlexSplit("a' b' c\\ d # comment\n\"e\\$f\""), ["a b", "c d", "e$f"]);
  assert.equal(shlexSplit("'unclosed"), null);
  assert.equal(shlexSplit("unterminated\\"), null);
});

test("invocations recover a tool call between dynamic siblings and strip output redirections", () => {
  const script =
    'primary=$(git rev-parse --git-common-dir); HTTPS_PROXY=http://127.0.0.1:6152 /opt/homebrew/bin/keiyaku -C "$primary" verify kei/foo-1234 2>&1 | tee "$log"';
  const invocations = extractCommandInvocations(script);
  assert.deepEqual(
    invocations.map(({ program }) => program),
    ["keiyaku", "tee"],
  );
  const [call] = invocations;
  assert.deepEqual(
    { ...call, env: { ...call!.env } },
    {
      program: "keiyaku",
      executable: "/opt/homebrew/bin/keiyaku",
      argv: ["/opt/homebrew/bin/keiyaku", "-C", "$primary", "verify", "kei/foo-1234"],
      args: [
        { value: "-C", literal: true },
        { value: "$primary", literal: false },
        { value: "verify", literal: true },
        { value: "kei/foo-1234", literal: true },
      ],
      env: { HTTPS_PROXY: "http://127.0.0.1:6152" },
    },
  );
  assert.deepEqual(parseCommandString(script), [unknown(script)]);
});

test("invocations track literal variables and directory changes without trusting stale bindings", () => {
  const setup = 'KEI="/opt/homebrew/bin/keiyaku"; WT="/repo/.keiyaku/wt/shire"; cd "$WT"';
  assert.deepEqual(extractCommandInvocations(`${setup} && "$KEI" status`), [
    {
      program: "keiyaku",
      executable: "/opt/homebrew/bin/keiyaku",
      cwd: "/repo/.keiyaku/wt/shire",
      argv: ["/opt/homebrew/bin/keiyaku", "status"],
      args: [{ value: "status", literal: true }],
    },
  ]);
  const reassigned = extractCommandInvocations(`${setup}; KEI=$(which keiyaku); "$KEI" ignore; keiyaku "$KEI"`);
  assert.deepEqual(
    reassigned.map(({ argv, args }) => [argv, args]),
    [[["keiyaku", "$KEI"], [{ value: "$KEI", literal: false }]]],
  );
  const scoped = extractCommandInvocations(
    'HOME=/opt/homebrew; KEI="${HOME}/bin/keiyaku"; (cd /private; "$KEI" one) & { cd /repo; "$KEI" two; }; "$KEI" three',
  );
  assert.deepEqual(
    scoped.map(({ argv, cwd }) => [argv, cwd]),
    [
      [["/opt/homebrew/bin/keiyaku", "one"], "/private"],
      [["/opt/homebrew/bin/keiyaku", "two"], "/repo"],
      [["/opt/homebrew/bin/keiyaku", "three"], "/repo"],
    ],
  );
});

test("invocations peel nested launchers and attach stdin without scanning heredoc bodies as commands", () => {
  const body = "# Contract Title\n\n## Intent\nShip it.\n";
  const bind = `keiyaku bind - <<'EOF'\n${body}EOF`;
  const launcher = shlexJoin(["/bin/zsh", "-lc", bind]);
  const script = `cd /repo; command -p nohup env MODE=plain time -p nice -n 5 ${launcher}; square --location .square/s.square build < topic.md`;
  const [first, second, ...extra] = extractCommandInvocations(script);
  assert.deepEqual(extra, []);
  assert.equal(first?.cwd, "/repo");
  assert.deepEqual(first?.argv, ["keiyaku", "bind", "-"]);
  assert.equal(first?.stdinText, body);
  assert.equal(first?.env?.MODE, "plain");
  assert.deepEqual(second?.argv, ["square", "--location", ".square/s.square", "build"]);
  assert.equal(second?.stdinPath, "topic.md");
  const here = "keiyaku bind - <<-ONE | tee out\n\tsquare hidden\n\tONE\nsquare express <<< 'one line'";
  assert.deepEqual(
    extractCommandInvocations(here).map(({ program, stdinText }) => [program, stdinText]),
    [
      ["keiyaku", "square hidden\n"],
      ["tee", undefined],
      ["square", "one line\n"],
    ],
  );
  const windows = String.raw`'C:\Program Files\keiyaku.exe' status`;
  assert.deepEqual(extractCommandInvocations(["pwsh", "-NoProfile", "-Command", windows])[0]?.argv, [
    String.raw`C:\Program Files\keiyaku.exe`,
    "status",
  ]);
  assert.deepEqual(
    extractCommandInvocations("command -v keiyaku").map(({ program }) => program),
    ["command"],
  );
});

test("invocation variable and environment lookups have no inherited prototype keys", () => {
  const [call] = extractCommandInvocations('__proto__=evil keiyaku "$toString" "$constructor" "$__proto__"');
  assert.deepEqual(call?.args, [
    { value: "$toString", literal: false },
    { value: "$constructor", literal: false },
    { value: "$__proto__", literal: false },
  ]);
  assert.ok(call?.env && Object.hasOwn(call.env, "__proto__"));
  assert.equal(call.env.__proto__, "evil");
  assert.equal(Object.getPrototypeOf(call.env), null);
});

test("invocation expansion stays bounded at 4096 characters and depth eight", () => {
  const assignments = ['A0="xxxx"'];
  for (let i = 1; i <= 15; i++) assignments.push(`A${i}="${`$A${i - 1}`.repeat(4)}"`);
  const script = `${assignments.join(";")}; keiyaku "$A5" "$A6" "$A15"`;
  const [call] = extractCommandInvocations(script);
  assert.equal(call?.args[0]?.value.length, 4096);
  assert.equal(call?.args[0]?.literal, true);
  assert.deepEqual(call?.args.slice(1), [
    { value: "$A6", literal: false },
    { value: "$A15", literal: false },
  ]);

  const nested = (depth: number, script: string) => "(".repeat(depth) + script + ")".repeat(depth);
  const children = `${nested(8, "keiyaku visible")} ; ${nested(9, "keiyaku hidden")} ; keiyaku sibling`;
  assert.deepEqual(
    extractCommandInvocations(children).map(({ argv }) => argv[1]),
    ["visible", "sibling"],
  );
  assert.deepEqual(
    extractCommandInvocations(["bash", "-lc", children]).map(({ argv }) => argv[1]),
    ["sibling"],
  );
});
