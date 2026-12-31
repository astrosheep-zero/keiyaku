import test from "node:test";
import assert from "node:assert/strict";
import { extractCommandHeadline, extractCommandInvocations } from "../src/shell-command/index.js";

test("headlines unwrap flattened launchers and preserve command spelling", () => {
  assert.equal(extractCommandHeadline("zsh -lc 'set -eu; cd src && npm run build"), "npm run build");
  assert.equal(extractCommandHeadline(`bash -c 'cd src && grep '"'"'a;b'"'"' index.ts'`), "grep 'a;b' index.ts");
  assert.equal(
    extractCommandHeadline(
      `"C:\\Program Files\\PowerShell\\pwsh.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -Command 'cd \`|; Get-Content README.md'`,
    ),
    "Get-Content README.md",
  );
  const extra = "bash -lc 'cd repo; make' build-arg || true";
  assert.equal(extractCommandHeadline(extra), extra);
});

test("headlines skip only leading setup with safe connectors", () => {
  assert.equal(extractCommandHeadline("source env; . local && A=1; export A\nunset B; cd dir && make"), "make");
  for (const command of [
    "VAR=1 npm test",
    "cd dir || exit",
    "cd dir |& show",
    "cd dir & make",
    "cd dir > log; make",
    "cd dir;",
    "(cd dir; make)",
    "cd 'truncated dir; make",
  ])
    assert.equal(extractCommandHeadline(command), command);
});

test("headlines strip only a trailing literal guard and keep the guarded redirections", () => {
  assert.equal(extractCommandHeadline("cd dir && make 2>&1 || true"), "make 2>&1");
  assert.equal(extractCommandHeadline(`bash -lc 'cd work && cat "$FILE" > out || true'`), 'cat "$FILE" > out');
  assert.equal(extractCommandHeadline("echo 'x || true'"), "echo 'x || true'");
  assert.equal(extractCommandHeadline("make || true > log"), "make || true > log");
  assert.equal(extractCommandHeadline("make || true &"), "make || true &");
  assert.equal(extractCommandHeadline("make || true |"), "make || true |");
  assert.equal(extractCommandHeadline("cat <<EOF || true\nbody\nEOF"), "cat <<EOF body EOF");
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
  const launcher = `/bin/zsh -lc "${bind}"`;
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
