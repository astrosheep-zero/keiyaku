import { lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { nukeAliases } from "../alias/index.js";
import type { WorldRoot } from "../world.js";
import { knownAkuma, type KnownAkuma } from "./akuma.js";
import { settleAkumaKill } from "./akuma-owner.js";
import { acquireLeash } from "./control.js";
import { AkumaResetStopError, removeAkumaCustody, removeEmptyDirectory, removeKnownRegularFile } from "./custody.js";
import { classifyHeartSchema, isHeartAbsent, readLifeSnapshot, type HeldAkumaLeash } from "./heart/index.js";
import { HeartNeedsUpgradeError } from "./heart/schema.js";
import { akumaRunRoot } from "./identity.js";

/** Retired caller-lineage record bytes remain known reset custody, never adoption. */
const LEGACY_LINEAGE_FILES = ["lineage-cache.sqlite", "lineage-cache.sqlite-wal", "lineage-cache.sqlite-shm"];

export { AkumaResetStopError } from "./custody.js";

async function hasRegularCustody(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isFile()) throw new AkumaResetStopError(`Akuma custody is not a regular file: ${path}`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

async function stopRunningAkuma(entry: KnownAkuma): Promise<HeldAkumaLeash> {
  const settled = await settleAkumaKill(entry.paths, undefined, true);
  if (settled.leash !== undefined) return settled.leash;
  throw new AkumaResetStopError(`Akuma ${entry.id} could not be stopped: ${settled.evidence}`);
}

async function removeEmptyAkumaRunRoot(world: WorldRoot): Promise<void> {
  const runRoot = akumaRunRoot(world);
  const custody = new Set([".gitignore", ...LEGACY_LINEAGE_FILES]);
  let names: readonly string[];
  try {
    names = await readdir(runRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (names.some((name) => !custody.has(name))) return;
  for (const name of names) await removeKnownRegularFile(join(runRoot, name));
  await removeEmptyDirectory(runRoot);
  await removeEmptyDirectory(dirname(runRoot));
}

type PreparedReset = Readonly<{ entry: KnownAkuma; leash: HeldAkumaLeash }>;

async function prepareReset(entry: KnownAkuma): Promise<PreparedReset | null> {
  const { paths, id } = entry;
  const schema = (await hasRegularCustody(paths.heart)) ? await classifyHeartSchema(paths) : "absent";
  if (!(await hasRegularCustody(paths.leash))) {
    if (schema === "absent") return null;
    throw new AkumaResetStopError(`Akuma ${id} has no leash`);
  }
  let leash: HeldAkumaLeash | null = null;
  try {
    const body = schema === "supported" ? (await readLifeSnapshot(paths, id)).latestBody : null;
    leash = body !== null && body.end === undefined ? await stopRunningAkuma(entry) : await acquireLeash(paths);
    if (leash === null) throw new AkumaResetStopError(`Akuma ${id} could not be verified stopped`);
    if (schema !== "supported") return { entry, leash };
    const { latestBody } = await readLifeSnapshot(paths, id);
    if (latestBody === null || (latestBody.end !== undefined && !latestBody.hung)) return { entry, leash };
    throw new AkumaResetStopError(`Akuma ${id} lacks proven provider retirement`);
  } catch (error) {
    leash?.release();
    if (error instanceof HeartNeedsUpgradeError || isHeartAbsent(error)) {
      throw new AkumaResetStopError(`Akuma ${id} could not be verified stopped: ${error.message}`);
    }
    throw error;
  }
}

export async function stopAkuma(world: WorldRoot, onRemoved?: (count: number) => void): Promise<() => Promise<void>> {
  const prepared: PreparedReset[] = [];
  const release = () => {
    for (const { leash } of prepared.reverse()) leash.release();
  };
  try {
    for (const entry of (await knownAkuma(world)).rows) {
      const custody = await prepareReset(entry);
      if (custody !== null) prepared.push(custody);
    }
  } catch (error) {
    release();
    throw error;
  }
  return async () => {
    try {
      await nukeAliases(world);
      for (const { entry } of prepared) {
        await removeAkumaCustody(entry);
        onRemoved?.(1);
      }
      await removeEmptyAkumaRunRoot(world);
    } finally {
      release();
    }
  };
}
