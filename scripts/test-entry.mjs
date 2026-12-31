import spawn from "cross-spawn";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** @param {string} command @param {string[]} args @param {NodeJS.ProcessEnv} [env] @returns {Promise<number>} */
function run(command, args, env = process.env) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", env });
    child.once("error", (error) => {
      console.error(error);
      resolve(1);
    });
    child.once("close", (code) => resolve(code ?? 1));
  });
}

const supplied = process.argv.slice(2);
const dev = supplied[0] === "--dev";
const explicitMode = dev || supplied[0] === "--release";
const runner = "scripts/run-tests.mjs";

/** @param {NodeJS.ProcessEnv} env */
async function runSuite(env) {
  /** @param {string} name */
  const npm = (name) => run("npm", ["run", name], env);
  const build = npm("build");
  if (dev) {
    const statuses = await Promise.all([build, npm("test:typecheck"), npm("test:architecture")]);
    return statuses.find((status) => status !== 0) ?? run(process.execPath, [runner], env);
  }
  const runtime = build.then(async (status) => {
    if (status !== 0) return [status];
    const compiled = await npm("test:compile");
    if (compiled !== 0) return [compiled];
    return Promise.all([npm("test:reachability"), run(process.execPath, [runner, "--compiled", "--test-concurrency=4"], env)]);
  });
  const checks = [];
  for (const name of ["test:typecheck", "format:check", "test:architecture", "test:maintainability"]) {
    checks.push(await npm(name));
  }
  return [...(await runtime), ...checks].find((status) => status !== 0) ?? 0;
}

if (explicitMode && supplied.length > 1) {
  console.error(`test:${dev ? "dev" : "release"} does not accept focused arguments; use npm test -- <files>.`);
  process.exitCode = 1;
} else if (!explicitMode && supplied.length > 0) {
  const args = supplied.map((argument) => (argument === "--runInBand" ? "--test-concurrency=1" : argument));
  process.exitCode = await run(process.execPath, [runner, ...args]);
} else {
  // Coverage requires uncached instrumentation.
  const cache = process.env.NODE_V8_COVERAGE || process.env.NODE_DISABLE_COMPILE_CACHE === "1"
    ? undefined
    : mkdtempSync(join(tmpdir(), "keiyaku-test-bytecode-"));
  try {
    process.exitCode = await runSuite(cache ? { ...process.env, NODE_COMPILE_CACHE: cache } : process.env);
  } finally {
    if (cache) rmSync(cache, { recursive: true, force: true });
  }
}
