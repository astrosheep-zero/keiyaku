import { temporaryDirectory } from "./support/process.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { isolateSquareFixtureLedger } from "./support/akuma-composition.js";
import { Akumas } from "../src/index.js";
import { spawnWindowsLauncher } from "../src/runtime/proc/launch.js";
import { consumeProcessStdout, runProcess, spawnDetachedProcess } from "../src/runtime/proc/run.js";
import { spawnStdioProcess } from "../src/runtime/proc/stdio.js";
import { World } from "../src/world.js";
import {
  appendNodeOptionsImport,
  cleanupSpawnCapableFixture,
  installAkumaBodyPidReceipt,
  killFixtureProcess,
  removeTempDirectory,
  restoreEnvironmentValues,
  waitForProcessExit as waitForExit,
  waitForFixtureFile,
} from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const IMAGE_SUBSYSTEM_WINDOWS_GUI = 2;
const CONSOLE_PROBE_TIMEOUT_MS = 20_000;
const packagedLauncher = resolve("build/src/runtime/proc/windows-launch.exe");

function peSubsystem(path: string): number {
  const bytes = readFileSync(path);
  assert.equal(bytes.toString("ascii", 0, 2), "MZ");
  const offset = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.toString("ascii", offset, offset + 4), "PE\0\0");
  const optional = offset + 24;
  const magic = bytes.readUInt16LE(optional);
  assert.ok(magic === 0x10b || magic === 0x20b);
  return bytes.readUInt16LE(optional + 68);
}

async function waitForFile(path: string, timeoutMs = 2_000): Promise<string> {
  await waitForFixtureFile(path, timeoutMs);
  return readFileSync(path, "utf8");
}

function launchNode(cwd: string, log: string, script: string, args: string[] = [], env = process.env) {
  return spawnDetachedProcess({ argv: [process.execPath, "-e", script, ...args], cwd, env, log });
}

test("the Windows release launcher is a GUI-subsystem x64 PE", async (t) => {
  if (process.platform !== "win32") {
    t.skip("the native release artifact is built only on Windows");
    return;
  }
  assert.equal(existsSync(packagedLauncher), true);
  const built = (await import(pathToFileURL(resolve("build/src/runtime/proc/launch.js")).href)) as {
    windowsLauncherPath(): string;
  };
  assert.equal(built.windowsLauncherPath(), packagedLauncher);
  assert.equal(peSubsystem(packagedLauncher), IMAGE_SUBSYSTEM_WINDOWS_GUI);
});

test("a missing Windows launcher fails with the typed spawn error", async (context) => {
  const root = temporaryDirectory(context, "keiyaku-v4-missing-launch-");
  await assert.rejects(
    () =>
      new Promise<void>((resolve, reject) => {
        const child = spawnWindowsLauncher(
          {
            argv: [process.execPath, "-e", ""],
            cwd: root,
            log: join(root, "stdio.log"),
          },
          join(root, "missing-windows-launch.exe"),
        );
        child.once("error", reject);
        child.once("spawn", () => reject(new Error("missing launcher unexpectedly spawned")));
        child.once("close", () => resolve());
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /ENOENT/);
      assert.equal((error as NodeJS.ErrnoException).code, "ENOENT");
      return true;
    },
  );
});

test("retained launch returns the target pid and release leaves it alive", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiyaku-v4-retained-"));
  const pidFile = join(root, "pid");
  const log = join(root, "stdio.log");
  let pid: number | undefined;
  try {
    const owned = await launchNode(root, log, [
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(`${pidFile}.pending`)}, String(process.pid));`,
      `fs.renameSync(${JSON.stringify(`${pidFile}.pending`)}, ${JSON.stringify(pidFile)});`,
      'setInterval(() => {}, 1000);',
    ].join("\n"));
    assert.ok(Number.isSafeInteger(owned.pid) && owned.pid > 0);
    // Keep cleanup custody even when the independent child receipt is malformed.
    pid = owned.pid;
    owned.release();
    const receiptPid = Number(await waitForFile(pidFile));
    assert.equal(receiptPid, pid);
    process.kill(pid, 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    process.kill(pid, 0);
  } finally {
    killFixtureProcess(pid);
    if (pid !== undefined) await waitForExit(pid);
    await removeTempDirectory(root);
  }
});

test("a released Akuma Body completes through Pi and an OpenAI chat completion endpoint", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "keiyaku-v4-windows-akuma-e2e-"));
  const worldRoot = await World.at(root);
  const home = join(root, "keiyaku-home");
  const piHome = join(root, "pi-home");
  const receipt = join(root, "chat-completion.receipt");
  const bodyPidReceipt = join(root, "body-pids");
  const fixtureFile = pathToFileURL(resolve("tests/support/openai-completion-fetch-fixture.mjs")).href;
  const settings = {
    PI_CODING_AGENT_DIR: piHome,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    OPENAI_API_KEY: "fixture",
    KEIYAKU_TEST_OPENAI_COMPLETION_RECEIPT: receipt,
  };
  const environment = Object.fromEntries(
    [...Object.keys(settings), "NODE_OPTIONS"].map((name) => [name, process.env[name]]),
  );
  const restoreBodyPidReceipt = installAkumaBodyPidReceipt(bodyPidReceipt);
  const restoreSquareLedger = isolateSquareFixtureLedger(root);
  let operationFailed = true;
  try {
    mkdirSync(join(home, "akumas"), { recursive: true });
    mkdirSync(piHome);
    writeFileSync(
      join(home, "akumas", "fixture.md"),
      "---\nprovider: pi\nmodel: fixture/fixture-chat\n---\n",
    );
    writeFileSync(
      join(piHome, "models.json"),
      `${JSON.stringify(
        {
          providers: {
            fixture: {
              baseUrl: "https://fixture.invalid/v1",
              api: "openai-completions",
              apiKey: "fixture",
              compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
              models: [
                {
                  id: "fixture-chat",
                  reasoning: false,
                  input: ["text"],
                  contextWindow: 4_096,
                  maxTokens: 128,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    Object.assign(process.env, settings);
    process.env.NODE_OPTIONS = appendNodeOptionsImport(fixtureFile, process.env.NODE_OPTIONS);

    const spawned = await Akumas.of(worldRoot).spawn({
      akumaName: "fixture",
      prompt: "Return the fixture answer.",
      cwd: process.cwd(),
      home,
      mode: "detach",
    });
    assert.equal(spawned.kind, "spawned");
    const handle = Akumas.of(worldRoot).akuma(spawned.akumaId);
    const { status } = await handle.wait({ timeoutMs: 15_000 });
    assert.deepEqual(
      readFileSync(receipt, "utf8")
        .split("\n")
        .filter((line) => line.length > 0),
      ["request"],
    );
    assert.equal((await handle.status()).life, "asleep");
    assert.ok(status.state === "done", JSON.stringify(status));
    assert.equal(status.answer, "fixture answer");
    const exact = await Akumas.of(worldRoot).history({ akuma: handle.id, id: status.turn });
    assert.ok(exact.kind === "akuma-exact");
    assert.deepEqual(exact.outcome, { turn: status.turn, state: status.state, at: status.at, answer: status.answer });
    operationFailed = false;
  } finally {
    try {
      const cleanup = await cleanupSpawnCapableFixture({
        fixturePath: root,
        pidReceiptPath: bodyPidReceipt,
        timeoutMs: 15_000,
        operationFailed,
      });
      if (cleanup.kind === "retained") t.diagnostic(`retained fixture ${root}: ${cleanup.diagnostic}`);
    } finally {
      restoreBodyPidReceipt();
      restoreSquareLedger();
      restoreEnvironmentValues(environment);
    }
  }
});

test("retained launch preserves no-shell argv and log bytes", async (context) => {
  const root = temporaryDirectory(context, "keiyaku-v4-launch-bytes-");
  const directory = "\u76ee\u5f55-\u00e4";
  const value = "caf\u00e9-\u2728";
  const cwd = join(root, directory);
  mkdirSync(cwd);
  const payload = ["", "a && b \u2728", "has space", 'quote"inside', "trailing\\", directory];
  const script =
    "process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd(), env: process.env.KEIYAKU_UNICODE }))";
  const retainedLog = join(cwd, "retained.log");
  const owned = await launchNode(cwd, retainedLog, script, payload, { ...process.env, KEIYAKU_UNICODE: value });
  await owned.exited;
  const childBytes = JSON.stringify({ argv: payload, cwd: realpathSync(cwd), env: value });
  assert.equal(readFileSync(retainedLog, "utf8"), `${childBytes}[child exit 0]\n`);
});

function consoleProbe(file: string, linger: boolean): string {
  return [
    'const { writeFileSync } = require("node:fs");',
    'const { execFileSync } = require("node:child_process");',
    `const script = "Add-Type -TypeDefinition '" +`,
    String.raw`'using System; using System.Runtime.InteropServices; public class C { [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); }'`,
    ` + "'; [C]::GetConsoleWindow()";`,
    "let handle = 'unknown';",
    "try { handle = String(execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true })).trim(); } catch (error) { handle = error.message; }",
    `writeFileSync(${JSON.stringify(file)}, JSON.stringify({ pid: process.pid, handle, tty: Boolean(process.stdout.isTTY) }));`,
    linger ? "setInterval(() => {}, 1000);" : "",
  ].join(" ");
}

function assertHiddenConsole(reported: { handle: string; tty: boolean }): void {
  assert.equal(reported.tty, false);
  assert.ok(reported.handle === "0" || reported.handle === "0x0", reported.handle);
}

test("Windows hosts hide consoles for retained children", { timeout: 90_000 }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("visible-console observation requires a Windows host");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "keiyaku-v4-windows-console-"));
  const checkConsole = async (name: string) => {
    const report = await waitForFile(join(root, `${name}-console`), CONSOLE_PROBE_TIMEOUT_MS);
    assertHiddenConsole(JSON.parse(report) as { handle: string; tty: boolean });
  };
  let owned: Awaited<ReturnType<typeof spawnDetachedProcess>> | undefined;
  let stdio: ReturnType<typeof spawnStdioProcess> | undefined;
  try {
    owned = await launchNode(root, join(root, "logged.log"), consoleProbe(join(root, "logged-console"), true));
    await checkConsole("logged");
    await owned.terminate(true);
    await waitForExit(owned.pid);

    for (const name of ["buffered", "stream"] as const) {
      const options = {
        argv: [process.execPath, "-e", consoleProbe(join(root, `${name}-console`), false)] as const,
        cwd: root,
        timeoutMs: CONSOLE_PROBE_TIMEOUT_MS,
      };
      if (name === "buffered") await runProcess(options);
      else await consumeProcessStdout(options, () => {});
      await checkConsole(name);
    }

    stdio = spawnStdioProcess({
      argv: [process.execPath, "-e", consoleProbe(join(root, "stdio-console"), true)],
      cwd: root,
    });
    await checkConsole("stdio");
    await stdio.close(true);
  } finally {
    try {
      await stdio?.close(true);
    } catch {
      /* preserve the observation failure */
    }
    try {
      await owned?.terminate(true);
    } catch {
      /* preserve the observation failure */
    }
    rmSync(root, { recursive: true, force: true });
  }
});
