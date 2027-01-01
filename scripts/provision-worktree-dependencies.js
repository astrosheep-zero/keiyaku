import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const cacheFingerprint = ".keiyaku-deps-inputs";

/** @param {string} cwd */
async function installDependencies(cwd) {
  const args = ["ci", "--ignore-scripts", "--prefer-offline"];
  const windows = process.platform === "win32";
  const command = windows ? ["npm", ...args].join(" ") : "npm";
  const child = spawn(command, windows ? [] : args, { cwd, stdio: "inherit", shell: windows });
  const code = await new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (exitCode, signal) => {
      if (signal !== null) reject(new Error(`npm ci terminated by ${signal}`));
      else resolveExit(exitCode);
    });
  });
  if (code !== 0) throw new Error(`npm ci exited with code ${code}`);
}

/** @param {unknown} error */
function errorCode(error) {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

/** @param {string} path */
async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return undefined;
  }
}

/** @param {string} cwd @param {Buffer} lockfile */
async function stagingInputs(cwd, lockfile) {
  // A checkout-local npm configuration must not be lost by moving npm ci to staging.
  if (await statIfPresent(join(cwd, ".npmrc"))) return;
  const packages = /** @type {Record<string, {link?: boolean, resolved?: string}> | undefined} */ (
    JSON.parse(lockfile.toString()).packages
  );
  if (!packages) return;
  const manifests = new Set(["package.json"]);
  for (const { link, resolved } of Object.values(packages)) {
    if (resolved === undefined) continue;
    if (resolved.startsWith("file:")) return; // A packed local dependency needs more than its manifest.
    if (!link || resolved === "" || resolved === ".") continue;
    const workspace = resolve(cwd, resolved);
    if (!workspace.startsWith(cwd + sep) || (await realpath(workspace)) !== workspace) return;
    manifests.add(join(resolved, "package.json"));
  }
  const inputs = new Map([["package-lock.json", lockfile]]);
  for (const manifest of manifests) inputs.set(manifest, await readFile(join(cwd, manifest)));
  return inputs;
}

/** @param {string} path */
async function removeEmptyLock(path) {
  try {
    await rmdir(path);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
  }
}

/** @param {string} lock */
async function recoverStaleLock(lock) {
  const stat = await statIfPresent(lock);
  if (!stat?.isDirectory()) return;
  const stages = await readdir(lock).catch((error) => {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  });
  // An empty abandoned lock is possible if the process died before creating its stage.
  if (stages.length === 0 && Date.now() - stat.mtimeMs <= 5000) return;
  for (const stage of stages) {
    const owner = /^node_modules\.tmp\.(\d+)\./u.exec(stage);
    if (!owner) return;
    try {
      process.kill(Number(owner[1]), 0);
      return;
    } catch (error) {
      if (errorCode(error) !== "ESRCH") return;
    }
    await rm(join(lock, stage), { recursive: true, force: true });
  }
  await removeEmptyLock(lock);
}

/** @param {string} entry @param {Map<string, Buffer>} inputs @param {string} fingerprint */
async function populateCache(entry, inputs, fingerprint) {
  const cached = join(entry, "node_modules");
  const lock = join(entry, "populate.lock");
  const deadline = performance.now() + 60_000;
  await mkdir(entry, { recursive: true });
  while (!(await statIfPresent(cached))) {
    try {
      await mkdir(lock);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      if (performance.now() >= deadline) return;
      // Recovery can itself involve deleting a large interrupted staging tree.
      await recoverStaleLock(lock);
      await delay(100);
      continue;
    }

    let stage;
    try {
      stage = await mkdtemp(join(lock, `node_modules.tmp.${process.pid}.`));
      // If empty-lock recovery overlapped acquisition, only a sole stage can populate.
      if ((await readdir(lock)).length !== 1 || (await statIfPresent(cached))) return;
      for (const [path, bytes] of inputs) {
        const destination = join(stage, path);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, bytes);
      }
      await installDependencies(stage);
      for (const path of inputs.keys()) {
        // A workspace with its own installed dependencies cannot be cloned as one tree.
        if (dirname(path) !== "." && (await statIfPresent(join(stage, dirname(path), "node_modules")))) return;
      }
      const stagedModules = join(stage, "node_modules");
      await mkdir(stagedModules, { recursive: true }); // npm may omit it for an empty dependency tree.
      await writeFile(join(stagedModules, cacheFingerprint), fingerprint);
      await rename(stagedModules, cached);
    } finally {
      if (stage !== undefined) await rm(stage, { recursive: true, force: true });
      await removeEmptyLock(lock);
    }
    return;
  }
}

/** @param {string} cwd @param {string} primaryWorktree */
async function cloneCachedDependencies(cwd, primaryWorktree) {
  const flags =
    process.platform === "darwin" ? ["-cR"] : process.platform === "linux" ? ["-a", "--reflink=auto"] : null;
  if (!flags) return false;
  const target = join(cwd, "node_modules");
  let cached;
  try {
    const lockfile = await readFile(join(cwd, "package-lock.json"));
    const inputs = await stagingInputs(cwd, lockfile);
    if (!inputs) return false;
    const key = createHash("sha256")
      .update(lockfile)
      .update(process.version)
      .update(process.platform)
      .update(process.arch)
      .digest("hex");
    const root = process.env.KEIYAKU_DEPS_CACHE_DIR ?? join(primaryWorktree, ".keiyaku", "cache", "deps");
    const entry = resolve(root, key);
    if (entry === target || entry.startsWith(target + sep)) return false;
    cached = join(entry, "node_modules");

    // Keep the lockfile key stable, but do not reuse a tree across incompatible install inputs.
    const hash = createHash("sha256");
    for (const [path, bytes] of inputs) hash.update(path).update("\0").update(bytes).update("\0");
    const npmEnv = Object.entries(process.env).filter(([name]) =>
      /^npm_config_(?:omit|include|production|only|dev|optional|install_strategy|install_links|legacy_peer_deps|workspaces?|include_workspace_root)$/iu.test(
        name,
      ),
    );
    const fingerprint = hash.update(JSON.stringify([process.env.NODE_ENV, npmEnv.sort()])).digest("hex");
    await populateCache(entry, inputs, fingerprint);
    if (
      !(await statIfPresent(cached))?.isDirectory() ||
      (await readFile(join(cached, cacheFingerprint), "utf8")) !== fingerprint
    )
      return false;
  } catch {
    return false;
  }

  await rm(target, { recursive: true, force: true });
  try {
    await execFileAsync("cp", [...flags, cached, target]);
    await unlink(join(target, cacheFingerprint));
    return true;
  } catch {
    await rm(target, { recursive: true, force: true });
    return false;
  }
}

/** @param {string} output */
function firstWorktreeFromPorcelain(output) {
  const worktree = output.split("\0")[0];
  if (worktree === undefined || !worktree.startsWith("worktree ")) {
    throw new Error("Git worktree porcelain output is missing a worktree path");
  }
  const path = worktree.slice("worktree ".length);
  if (path.length === 0) throw new Error("Git worktree porcelain output has an empty worktree path");
  return resolve(path);
}

/** @param {string} path */
async function insideWorkTree(path) {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: path });
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

/** @param {string} cwd */
function primaryFromManagedCwd(cwd) {
  const parent = dirname(cwd);
  return basename(parent) === "wt" && basename(dirname(parent)) === ".keiyaku" ? dirname(dirname(parent)) : undefined;
}

const cwd = await realpath(process.cwd());
const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain", "-z"], { cwd });
const main = firstWorktreeFromPorcelain(stdout);
const primaryWorktree = await realpath((await insideWorkTree(main)) ? main : (primaryFromManagedCwd(cwd) ?? cwd));
const managedWorktrees = join(primaryWorktree, ".keiyaku", "wt");
const isManagedWorktree = dirname(cwd) === managedWorktrees;

if (!isManagedWorktree) {
  if (!(await cloneCachedDependencies(cwd, primaryWorktree))) await installDependencies(cwd);
} else {
  const sharedDependencies = join(primaryWorktree, "node_modules");
  const sharedStat = await lstat(sharedDependencies);
  if (!sharedStat.isDirectory()) throw new Error(`${sharedDependencies} is not a dependency directory`);

  const worktreeDependencies = join(cwd, "node_modules");
  try {
    const worktreeStat = await lstat(worktreeDependencies);
    const linkedTarget = worktreeStat.isSymbolicLink()
      ? resolve(dirname(worktreeDependencies), await readlink(worktreeDependencies))
      : undefined;
    if (linkedTarget === sharedDependencies) await unlink(worktreeDependencies);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  }
}
