import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const { CALLER_ENVIRONMENT_PREFIXES, CALLER_ENVIRONMENT_NAMES, isolatedTestEnvironment, isCallerEnvironmentKey } =
  (await import(pathToFileURL(resolve("scripts/test-environment.mjs")).href)) as {
    CALLER_ENVIRONMENT_PREFIXES: readonly string[];
    CALLER_ENVIRONMENT_NAMES: readonly string[];
    isolatedTestEnvironment(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv;
    isCallerEnvironmentKey(key: string, platform?: NodeJS.Platform): boolean;
  };

const runner = resolve("scripts/run-tests.mjs");

test("the test environment scrubs caller identity but keeps test selectors and unrelated inputs", () => {
  const keys = [...CALLER_ENVIRONMENT_PREFIXES.map((prefix) => `${prefix}POISONED`), ...CALLER_ENVIRONMENT_NAMES];
  const inherited = {
    ...Object.fromEntries(keys.map((key) => [key, "caller"])),
    HOME: "caller-home",
    KEIYAKU_HOME: "caller-home",
    SQUARE_DELIVERY: "caller-ledger",
    KEIYAKU_PUBLIC_PACKAGE: "package-under-test",
    TEST_SENTINEL: "fixture value",
  };
  const home = resolve("fixture-home");
  assert.deepEqual(isolatedTestEnvironment(inherited, home), {
    HOME: home,
    USERPROFILE: home,
    KEIYAKU_HOME: home,
    SQUARE_DELIVERY: join(home, "delivery.sqlite"),
    KEIYAKU_PUBLIC_PACKAGE: "package-under-test",
    TEST_SENTINEL: "fixture value",
  });
});

test("caller-environment matching only folds key case on Windows", () => {
  assert.equal(isCallerEnvironmentKey("keiyaku_actor_id", "win32"), true);
  assert.equal(isCallerEnvironmentKey("keiyaku_actor_id", "linux"), false);
  assert.equal(isCallerEnvironmentKey("keiyaku_public_package", "win32"), false);
});

test("a nested runner starts a new test process with isolated caller inputs", () => {
  const env = {
    ...process.env,
    TEST_SENTINEL: "sentinel bytes",
    KEIYAKU_SCRUBBED_SENTINEL: "caller",
    KEIYAKU_PUBLIC_PACKAGE: "fixture-public-package",
  };
  const result = spawnSync(process.execPath, [runner, "--test-reporter=spec", "tests/fixtures/run-tests-environment.test.mjs"], {
    encoding: "utf8",
    env,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /repository test environment preserves selected values and scrubs reserved ones/u);
});

test("explicit test selections refuse a missing file", () => {
  const result = spawnSync(process.execPath, [runner, "tests/does-not-exist.test.ts"], { encoding: "utf8" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Test selection contains missing file\(s\): tests\/does-not-exist\.test\.ts/u);
});
