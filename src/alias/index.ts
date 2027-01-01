import { authorityCorruptionError } from "../core/facts/errors.js";
import { isKeiyakuError } from "../errors.js";
import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseAkumaId, type AkumaId } from "../akuma/identity.js";
import { replaceFileDurably } from "../coordination/durable-file.js";
import {
  acquireSqliteTransactionLock,
  SqliteTransactionLockError,
  tryAcquireSqliteTransactionLock,
} from "../coordination/sqlite-transaction-lock.js";
import { parseAkumaAlias, parseReadableAkumaAlias, type AkumaAlias } from "../identity/selector.js";
import type { WorldRoot } from "../world.js";

const VERSION = 1;

export type AliasBinding = Readonly<{ alias: AkumaAlias; akumaId: AkumaId }>;
export type AliasMove = Readonly<{ alias: AliasBinding; previous: AkumaId | null; closeWarning?: string }>;

type AliasFile = Readonly<{
  version: typeof VERSION;
  aliases: Readonly<Record<string, string>>;
}>;

function paths(world: WorldRoot): Readonly<{ authority: string; lock: string }> {
  if (typeof world !== "string" || world.trim().length === 0) {
    throw new TypeError("Alias world must be a nonblank path");
  }
  return {
    authority: resolve(world, ".keiyaku", "akuma", "alias.json"),
    lock: resolve(world, ".keiyaku", "locks", "akuma-alias.sqlite"),
  };
}

function canonical(bindings: readonly AliasBinding[]): string {
  const aliases = Object.fromEntries(
    bindings
      .slice()
      .sort((left, right) => Buffer.compare(Buffer.from(left.alias), Buffer.from(right.alias)))
      .map((binding) => [binding.alias, binding.akumaId]),
  );
  const file: AliasFile = { version: VERSION, aliases };
  return `${JSON.stringify(file)}\n`;
}

function corruption(message: string, cause?: unknown): never {
  throw authorityCorruptionError(message, cause === undefined ? {} : { cause });
}

function decode(path: string, bytes: string): readonly AliasBinding[] {
  let value: unknown;
  try {
    if (!bytes.endsWith("\n") || bytes.slice(0, -1).includes("\n")) {
      corruption(`Alias file is not one canonical JSON line: ${path}`);
    }
    value = JSON.parse(bytes);
  } catch (error) {
    if (isKeiyakuError(error, "authority-corruption")) throw error;
    return corruption(`invalid Alias JSON: ${path}`, error);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    corruption(`Alias file must be an object: ${path}`);
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 2 || !Object.hasOwn(record, "version") || !Object.hasOwn(record, "aliases")) {
    corruption(`Alias file has invalid fields: ${path}`);
  }
  if (record.version !== VERSION) corruption(`Alias file version must be ${VERSION}: ${path}`);
  if (typeof record.aliases !== "object" || record.aliases === null || Array.isArray(record.aliases)) {
    corruption(`Alias map must be an object: ${path}`);
  }
  const bindings: AliasBinding[] = [];
  for (const [rawAlias, rawAkuId] of Object.entries(record.aliases as Record<string, unknown>)) {
    if (typeof rawAkuId !== "string") corruption(`Alias target must be an AkumaId: ${path}`);
    try {
      bindings.push({ alias: parseReadableAkumaAlias(rawAlias), akumaId: parseAkumaId(rawAkuId).id });
    } catch (error) {
      return corruption(`Alias binding is invalid: ${path}`, error);
    }
  }
  bindings.sort((left, right) => Buffer.compare(Buffer.from(left.alias), Buffer.from(right.alias)));
  if (canonical(bindings) !== bytes) corruption(`Alias bytes are not canonical: ${path}`);
  return bindings;
}

async function read(path: string): Promise<readonly AliasBinding[]> {
  try {
    return decode(path, await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function regularFile(path: string): Promise<boolean> {
  try {
    const value = await lstat(path);
    if (!value.isFile() || value.isSymbolicLink()) throw new Error(`Alias custody is not a regular file: ${path}`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function nukeAliases(world: WorldRoot): Promise<void> {
  const location = paths(world);
  const initialAuthority = await regularFile(location.authority);
  const initialLock = await regularFile(location.lock);
  if (!initialAuthority && !initialLock) return;

  const held = await acquireSqliteTransactionLock({ path: location.lock, mode: "immediate" });
  try {
    // Alias writers use this same custody lock. Observe after acquiring it so
    // an authority committed by a prior holder is part of this reset sweep.
    const authorityPresent = await regularFile(location.authority);
    if (authorityPresent) {
      await read(location.authority);
      await unlink(location.authority);
    }
  } finally {
    held.close();
  }
}

export async function readAliases(world: WorldRoot): Promise<readonly AliasBinding[]> {
  return await read(paths(world).authority);
}

export type HeldAliasCustody = Readonly<{
  removeForAkuma(akumaId: AkumaId): Promise<void>;
  release(): void;
}>;

/**
 * Take the same authority lock Alias writers use and read the current bindings
 * under it. A holder keeps the lock across its cross-authority decision and
 * effect, so no Alias move can commit between them. Null means another writer
 * holds the authority; the caller must leave its subject untouched.
 */
export async function tryAcquireAliasCustody(world: WorldRoot): Promise<HeldAliasCustody | null> {
  const location = paths(world);
  const held = await tryAcquireSqliteTransactionLock({ path: location.lock, mode: "immediate" });
  if (held === null) return null;
  try {
    let bindings = await read(location.authority);
    return {
      async removeForAkuma(akumaId) {
        const remaining = bindings.filter((binding) => binding.akumaId !== akumaId);
        if (remaining.length === bindings.length) return;
        await replaceFileDurably(location.authority, canonical(remaining));
        bindings = remaining;
      },
      release: () => held.close(),
    };
  } catch (error) {
    held.close();
    throw error;
  }
}

export async function moveAlias(
  input: Readonly<{
    world: WorldRoot;
    alias: AkumaAlias;
    akumaId: AkumaId;
    signal?: AbortSignal;
  }>,
): Promise<AliasMove> {
  const alias = parseAkumaAlias(input.alias);
  const akumaId = parseAkumaId(input.akumaId).id;
  const location = paths(input.world);
  const held = await acquireSqliteTransactionLock({
    path: location.lock,
    mode: "immediate",
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  let previous: AkumaId | null;
  try {
    input.signal?.throwIfAborted();
    const current = await read(location.authority);
    previous = current.find((binding) => binding.alias === alias)?.akumaId ?? null;
    const next = [...current.filter((binding) => binding.alias !== alias), { alias, akumaId }];
    await mkdir(dirname(location.authority), { recursive: true });
    await replaceFileDurably(location.authority, canonical(next));
  } catch (error) {
    try {
      held.close();
    } catch (retirement) {
      const message = `${error instanceof Error ? error.message : String(error)}\nAlias writer close also failed: ${String(retirement)}`;
      throw new AggregateError([error, retirement], message, { cause: error });
    }
    throw error;
  }
  const move = { alias: { alias, akumaId }, previous };
  try {
    held.close();
    return move;
  } catch (error) {
    if (!(error instanceof SqliteTransactionLockError) || error.reason !== "release-failed") throw error;
    return { ...move, closeWarning: error.message };
  }
}
