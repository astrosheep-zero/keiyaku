import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { cliExitCode } from "../src/cli/streams.js";
import { main } from "../src/cli/main.js";
import { captureOutput } from "./support/cli-fixtures.js";
import { renderAkumaHelp, renderContractHelp, renderDebtHelp, renderRootHelp } from "../src/cli/help.js";

test("the runtime maps the six process outcomes", () => {
  assert.deepEqual((["accepted", "refused", "retryable", "failed", "unsatisfied", "usage"] as const).map(cliExitCode), [0, 1, 2, 3, 4, 64]);
});

test("command family and leaf help expose executable usage and flags", () => {
  const root = renderRootHelp();
  assert.match(root, /^usage  keiyaku <command> \[options\]$/mu);
  assert.doesNotMatch(root, /--workdir <path>/u);
  assert.match(root, /75 incomplete/u);
  assert.match(root, /--version/u);
  const addHelp = renderDebtHelp("add");
  assert.match(addHelp, /^usage  keiyaku debt add <TITLE>.*\n {6}keiyaku debt add -\n {6}common options:/mu);
  const updateHelp = renderDebtHelp("update");
  assert.match(updateHelp, /^usage  keiyaku debt update .*\n {6}\[--note .*\n {6}\[--priority .*\n {6}common options:/mu);
  assert.equal(updateHelp.match(/common options:/gu)?.length, 1);
  assert.ok(updateHelp.includes('{"oldText":"...","newText":"..."}'));
  const tellHelp = renderAkumaHelp("tell");
  assert.match(tellHelp, /usage  keiyaku tell/u);
  assert.match(tellHelp, /--wait <duration>/u);
  assert.match(renderAkumaHelp("wait"), /\[--duration <duration>\]/u);
  assert.match(renderAkumaHelp("spawn"), /\[--workdir <path>\]/u);
  assert.match(renderAkumaHelp("surveil"), /usage  keiyaku surveil <aku\/\.\.\.\|@name>/u);
  assert.match(renderAkumaHelp("unsurveil"), /usage  keiyaku unsurveil <aku\/\.\.\.\|@name>/u);
  const amendHelp = renderContractHelp("amend");
  assert.match(amendHelp, /amend .*--reason <text>/u);
  assert.match(amendHelp, /at least one change/u);
  assert.match(renderContractHelp("abandon"), /abandon .*\[--reason <text>\]/u);
  assert.ok(amendHelp.includes("--old <text> --new <text>"));
  assert.ok(amendHelp.includes('{"oldText":"...","newText":"..."}'));
  const verifyHelp = renderContractHelp("verify");
  assert.match(verifyHelp, /usage  keiyaku verify/u);
  assert.match(verifyHelp, /--index <n>/u);
  const showHelp = renderContractHelp("show");
  assert.match(showHelp, /usage  keiyaku show \[<kei\/\.\.\.>\]/u);
  assert.match(showHelp, /--json/u);
  assert.match(renderContractHelp("status"), /status \[<kei\/\.\.\.\|aku\/\.\.\.\|@alias>\]/u);
  const lsHelp = renderContractHelp("ls");
  assert.match(lsHelp, /ls aku\[\/\] \[--mine\] \[--active \| --settled \| --all\] \[--limit <count>\]/u);
  assert.match(lsHelp, /ls aku\/<name>\[\/\]/u);
  assert.match(lsHelp, /ls names\[\/\] \[--limit <count>\]/u);
  assert.match(renderContractHelp("settings"), /verification\.mode[\s\S]*\bplugins\b/u);
  assert.match(renderContractHelp("deliver"), /clean target movement reintegrates automatically/u);
  assert.match(renderContractHelp("review"), /keeps its review across rebase or clean target movement/u);
  assert.match(renderAkumaHelp("surveil"), /tell subscribe you automatically across turns/u);
});

test("help is stdout zero without an absent world and verify help stays complete on a narrow TTY", async () => {
  const absent = "/definitely/absent/keiyaku-world";
  const { exit, stdout, stderr } = await captureOutput(() => main(["-C", absent, "debt", "unknown", "--json", "-", "--help"]));
  assert.equal(exit, 0);
  assert.match(stdout, /^usage  keiyaku debt <command>/u);
  assert.equal(stderr, "");
  assert.doesNotMatch(stdout, /^\{/u);
  const narrow = await captureOutput(() => { Object.assign(process.stdout, { isTTY: true, columns: 12 }); return main(["-C", absent, "verify", "--help"]); });
  assert.equal(narrow.exit, 0);
  assert.equal(narrow.stdout, `${renderContractHelp("verify").trimEnd()}\n`);
  assert.equal(narrow.stderr, "");
});

test("version is stdout zero and does not enter an absent world", () => {
  const root = resolve(import.meta.dirname, import.meta.url.endsWith(".js") ? "../.." : "..");
  const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { name: string; version: string };
  assert.equal(manifest.name, "@astrosheep/keiyaku");
  const compiled = import.meta.url.endsWith(".js");
  const cli = resolve(root, compiled ? "build/src/cli/index.js" : "src/cli/index.ts");
  const result = spawnSync(
    process.execPath,
    [...(compiled ? [] : ["--import", "tsx"]), cli, "-C", "/definitely/absent/keiyaku-world", "--version"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0);
  assert.equal(result.stdout, `${manifest.version}\n`);
  assert.equal(result.stderr, "");
});
