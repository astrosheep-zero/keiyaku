import { spawnSync } from "node:child_process";
import { existsSync, globSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedTestEnvironment } from "./test-environment.mjs";

// Node accepts these values either after '=' or as the next argument.
const valueOptions = new Set([
  "--test-concurrency",
  "--test-global-setup",
  "--test-name-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-shard",
  "--test-skip-pattern",
  "--test-timeout",
  "--test-isolation",
  "--experimental-test-isolation",
  "--test-rerun-failures",
  "--test-random-seed",
  "--experimental-test-tag-filter",
  "--test-coverage-branches",
  "--test-coverage-functions",
  "--test-coverage-lines",
  "--test-coverage-include",
  "--test-coverage-exclude",
]);
const supplied = process.argv.slice(2);
const options = [];
const selections = [];
let compiled = false;
for (let index = 0; index < supplied.length; index += 1) {
  const argument = supplied[index];
  if (argument === undefined) break;
  if (argument === "--compiled") {
    compiled = true;
  } else if (argument.startsWith("--")) {
    options.push(argument);
    const value = supplied[index + 1];
    if (valueOptions.has(argument) && value !== undefined && !value.startsWith("--")) {
      options.push(value);
      index += 1;
    }
  } else {
    selections.push(argument);
  }
}

if (selections.length === 0) selections.push(...globSync(["tests/**/*.test.ts", "tests/maintainability.test.js"]).sort());
if (selections.length === 0) {
  console.error("No test files matched the default test patterns.");
  process.exit(1);
}
const files = new Set();
const missing = [];
for (const selection of selections) {
  const matches = existsSync(selection) ? [selection] : globSync(selection);
  if (matches.length === 0) missing.push(selection);
  for (const match of matches) files.add(match);
}
if (missing.length > 0) {
  console.error(`Test selection contains missing file(s): ${missing.join(", ")}`);
  process.exit(1);
}
const runtimeFiles = [...files].map((file) => (compiled ? join(".test-build", file.replace(/\.ts$/u, ".js")) : file));
if (compiled && runtimeFiles.some((file) => !existsSync(file))) {
  console.error("Compiled test files are missing; run npm run test:compile first.");
  process.exit(1);
}
const reporterOptions = options.some((option) => option === "--test-reporter" || option.startsWith("--test-reporter="))
  ? []
  : ["--test-reporter=dot"];
const loader = compiled ? ["--enable-source-maps"] : ["--import", "tsx"];
// Keep the fixture home canonical even when the system temporary directory is a symlink.
const fixtureHome = realpathSync.native(mkdtempSync(join(tmpdir(), "keiyaku-test-home-")));
const environment = isolatedTestEnvironment(process.env, fixtureHome);
delete environment.NODE_TEST_CONTEXT;
try {
  const result = spawnSync(process.execPath, [...loader, "--test", ...reporterOptions, ...options, ...runtimeFiles], {
    stdio: "inherit",
    env: environment,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(fixtureHome, { recursive: true, force: true });
}
