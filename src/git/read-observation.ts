import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { join } from "node:path";
import { authorityCorruptionError } from "../core/facts/errors.js";
import { gitObjectId } from "./identity.js";
import { parseTreeEntries, validPath, type TreeEntry } from "./tree.js";
import type { GitOid, GitSnapshot } from "./repository.js";
import { executeGit, executeLiteralGit, GitPlumbingError, type GitRepository } from "./process.js";

export const GIT_REF = "refs/heads/keiyaku-state";
export const GIT_FORMAT_PATH = "meta/format.json";
const CURRENT_FORMAT_VERSION = 4;
export const GIT_FORMAT_BYTES = `{"version":${CURRENT_FORMAT_VERSION}}\n`;

export function assertRef(ref: string): void {
  const linkedWorktreeHead = /^worktrees\/(?!\.)(?![^/]*\.lock\/)(?![^/]*\.\.)[^/\s\0~^:?*\[\\]+\/HEAD$/u.test(ref);
  if (
    !linkedWorktreeHead &&
    (!ref.startsWith("refs/") || /[\s\0]/.test(ref) || ref.endsWith("/") || ref.includes(".."))
  )
    throw new Error(`invalid Git ref: ${ref}`);
}

export function assertAssertionRef(ref: string): void {
  if (ref !== "HEAD") assertRef(ref);
}

async function readExactRef(repository: GitRepository, ref: string): Promise<GitOid | null> {
  try {
    const oid = (await executeGit(repository, ["show-ref", "--verify", "--hash", "--", ref])).toString("utf8").trim();
    return gitObjectId(oid, `ref ${ref}`);
  } catch (error) {
    if (!(error instanceof GitPlumbingError) || error.status !== 128) throw error;
    // Quiet verification distinguishes a missing ref (1) from a bad object (128).
    try {
      await executeGit(repository, ["show-ref", "--verify", "--quiet", "--", ref]);
    } catch (check) {
      if (check instanceof GitPlumbingError) {
        if (check.status === 1) return null;
        if (check.status === 128) throw error;
      }
      throw check;
    }
    throw error;
  }
}

function missingRefStorage(error: unknown): false {
  if (!(error instanceof Error) || !("code" in error)) throw error;
  if (error.code === "ENOENT") return false;
  throw new GitPlumbingError({ status: null, stderr: "", message: error.message }, { cause: error });
}

async function legacyPrivateRefAbsent(repository: GitRepository): Promise<boolean> {
  const backend = await executeGit(repository, [
    "config",
    "--local",
    "--default",
    "files",
    "--get",
    "extensions.refstorage",
  ]);
  if (backend.toString("utf8").trim() !== "files") return false;
  const loose = join(repository.commonDirectory, GIT_REF);
  if (await lstat(loose).then(() => true, missingRefStorage)) {
    await access(loose, constants.R_OK).catch(missingRefStorage);
    return false;
  }
  // A quiet miss cannot prove absence if Git could not read the other carrier.
  await access(join(repository.commonDirectory, "packed-refs"), constants.R_OK).catch(missingRefStorage);
  return true;
}

async function readPrivateRefAfterQuietMiss(repository: GitRepository, miss: GitPlumbingError): Promise<GitOid | null> {
  try {
    await executeGit(repository, ["show-ref", "--exists", GIT_REF]);
  } catch (error) {
    if (!(error instanceof GitPlumbingError)) throw error;
    if (error.status === 2) return null;
    if (error.status !== 129) throw error;
    // Older Git does not support --exists. Only the known files backend can prove absence here.
    if (await legacyPrivateRefAbsent(repository)) return null;
  }
  // An exact ref can exist yet fail to resolve, or have appeared since the first lookup.
  const oid = await readExactRef(repository, GIT_REF);
  if (oid === null) throw miss;
  return oid;
}

export async function readRef(repository: GitRepository, ref: string): Promise<GitOid | null> {
  assertAssertionRef(ref);
  // User branches are literal coordinates, not revision expressions.
  if (ref.startsWith("refs/heads/") && ref !== GIT_REF) return readExactRef(repository, ref);
  try {
    const oid = (await executeGit(repository, ["rev-parse", "--verify", "--quiet", ref])).toString("utf8").trim();
    if (oid.length === 0 && ref === GIT_REF) throw authorityCorruptionError(`empty Git ref lookup: ${ref}`);
    return oid.length === 0 ? null : gitObjectId(oid, `ref ${ref}`);
  } catch (error) {
    if (!(error instanceof GitPlumbingError) || error.status !== 1) throw error;
    if (ref !== GIT_REF) return null;
    if (error.stdout.length !== 0 || error.stderr.length !== 0) throw error;
    return readPrivateRefAfterQuietMiss(repository, error);
  }
}

const gitReadObservationBrand: unique symbol = Symbol("GitReadObservation");
const gitDecodeChannelBrand: unique symbol = Symbol("GitDecodeChannel");

export type GitBlobResult = Readonly<{ kind: "present"; bytes: Buffer }> | Readonly<{ kind: "missing" }>;

export type GitReadObservation = Readonly<{
  readonly [gitReadObservationBrand]: true;
  repository: GitRepository;
  snapshot: GitSnapshot;
  selectPaths(paths: readonly string[]): Promise<GitSnapshot["paths"]>;
  /** Immediate children, including trees, named relative to the requested directory. */
  readDirectory(path: string): Promise<ReadonlyMap<string, TreeEntry>>;
  readObjects(oids: readonly GitOid[]): Promise<ReadonlyMap<GitOid, GitObjectResult>>;
  readBlobs(oids: readonly GitOid[]): Promise<ReadonlyMap<GitOid, GitBlobResult>>;
  resolveRef(ref: string): Promise<GitOid | null>;
}>;

export type GitObjectResult =
  | Readonly<{ kind: "present"; type: string; bytes: Buffer }>
  | Readonly<{ kind: "missing" }>;

export type GitTreeSelection = Readonly<{
  paths?: readonly string[];
  subtrees?: readonly string[];
}>;

export type GitDecodeChannel = Readonly<{
  readonly [gitDecodeChannelBrand]: true;
  readObjects(oids: readonly GitOid[]): Promise<ReadonlyMap<GitOid, GitObjectResult>>;
  readRef(ref: string): Promise<GitOid | null>;
  readTreeSelection(root: GitOid, selection: GitTreeSelection | null): Promise<GitSnapshot["paths"]>;
  readDirectory(root: GitOid, path: string): Promise<ReadonlyMap<string, TreeEntry>>;
}>;

function parseBatch(output: Buffer, oids: readonly GitOid[]): ReadonlyMap<GitOid, GitObjectResult> {
  const malformed = (detail: string): never => {
    throw new GitPlumbingError({
      stderr: Buffer.alloc(0),
      status: null,
      message: `malformed cat-file --batch output: ${detail}`,
    });
  };
  const objects = new Map<GitOid, GitObjectResult>();
  let offset = 0;
  for (const oid of oids) {
    const end = output.indexOf(0x0a, offset);
    if (end < 0) malformed(`missing header for ${oid}`);
    const fields = output.subarray(offset, end).toString("utf8").split(" ");
    offset = end + 1;
    if (fields.length === 2 && fields[0] === oid && fields[1] === "missing") {
      objects.set(oid, { kind: "missing" });
      continue;
    }
    const [, type, length] = fields;
    if (fields.length !== 3 || fields[0] !== oid || !/^(blob|tree|commit|tag)$/.test(type ?? ""))
      malformed(`unexpected header for ${oid}`);
    if (!/^(0|[1-9][0-9]*)$/.test(length ?? "")) malformed(`invalid size for ${oid}`);
    const size = Number(length);
    if (!Number.isSafeInteger(size) || size > output.length - offset) malformed(`invalid content length for ${oid}`);
    const bytes = output.subarray(offset, offset + size);
    offset += size;
    if (output[offset] !== 0x0a) malformed(`missing content delimiter for ${oid}`);
    offset += 1;
    objects.set(oid, { kind: "present", type: type!, bytes });
  }
  if (offset !== output.length) malformed("trailing bytes");
  return objects;
}

async function readObjectBatch(repository: GitRepository, oids: readonly GitOid[], literal = false) {
  const execute = literal ? executeLiteralGit : executeGit;
  return parseBatch(await execute(repository, ["cat-file", "--batch"], `${oids.join("\n")}\n`), oids);
}

/** Fresh byte evidence for exact OIDs, independent of replacement refs and observation caches. */
export async function readLiteralObjects(repository: GitRepository, oids: readonly GitOid[]) {
  if (oids.length === 0) return new Map<GitOid, GitObjectResult>();
  for (const oid of oids) gitObjectId(oid, "Git object");
  return await readObjectBatch(repository, oids, true);
}

async function allTrees(repository: GitRepository, oids: readonly GitOid[]): Promise<boolean> {
  const metadata = `${oids.join("\n")}\n`;
  const output = await executeGit(repository, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], metadata);
  const lines = output.toString("utf8").split("\n");
  const typeLine = /^([0-9a-f]+) (tree|blob|commit|tag|missing)$/u;
  if (
    lines.pop() !== "" ||
    lines.length !== oids.length ||
    lines.some((line, index) => typeLine.exec(line)?.[1] !== oids[index])
  )
    throw new GitPlumbingError({ stderr: "", status: null, message: "malformed cat-file --batch-check output" });
  return lines.every((line) => line.endsWith(" tree"));
}

function indexTree(path: string, entries: ReadonlyMap<string, TreeEntry>, leaves: Map<string, TreeEntry>) {
  const directories = new Map<string, Map<string, TreeEntry>>([[path, new Map()]]);
  for (const [relative, entry] of entries) {
    const full = path.length === 0 ? relative : `${path}/${relative}`;
    const slash = full.lastIndexOf("/");
    const parent = slash < 0 ? "" : full.slice(0, slash);
    directories.get(parent)!.set(full.slice(slash + 1), entry);
    if (entry.type === "tree") directories.set(full, new Map());
    else leaves.set(full, entry);
  }
  return directories;
}

/** Native directory reads rooted only in an immutable tree, shared by later selections. */
function treeLoader(repository: GitRepository, root: GitOid) {
  const directoriesAreCorrupt = async (output: Buffer): Promise<boolean> => {
    try {
      const oids = new Set(
        [...parseTreeEntries(output).values()].filter((entry) => entry.type === "tree").map(({ oid }) => oid),
      );
      return oids.size > 0 && !(await allTrees(repository, [...oids]));
    } catch {
      // Partial listings and failed probes cannot prove the cause of the native failure.
      return false;
    }
  };
  const list = async (oid: GitOid, recursive = false): Promise<ReadonlyMap<string, TreeEntry>> => {
    if (!(await allTrees(repository, [oid])))
      throw authorityCorruptionError(`Git directory object is missing or not a tree: ${oid}`);
    const args = ["ls-tree", "-z", ...(recursive ? ["-r", "-t"] : []), oid];
    const output = await executeGit(repository, args).catch(async (error: unknown) => {
      if (!recursive || !(error instanceof GitPlumbingError) || error.status === null || repository.signal?.aborted)
        throw error;
      if (await directoriesAreCorrupt(error.stdout))
        throw authorityCorruptionError("Git directory object is missing or not a tree", { cause: error });
      throw error;
    });
    return parseTreeEntries(output);
  };
  const pending = new Map<string, Promise<ReadonlyMap<string, TreeEntry>>>();
  const directory = (path: string, oid: GitOid) => {
    const loaded = pending.get(path) ?? list(oid);
    pending.set(path, loaded);
    return loaded;
  };
  const select = async (path: string): Promise<readonly [string, TreeEntry] | undefined> => {
    validPath(path);
    let oid = root;
    let prefix = "";
    for (const name of path.split("/")) {
      const entry = (await directory(prefix, oid)).get(name);
      if (entry === undefined) return undefined;
      prefix = prefix.length === 0 ? name : `${prefix}/${name}`;
      if (prefix === path || entry.type !== "tree") return [prefix, entry];
      oid = entry.oid;
    }
    return undefined;
  };
  return {
    async readDirectory(path: string): Promise<ReadonlyMap<string, TreeEntry>> {
      const selected = await select(path);
      if (selected === undefined) return new Map();
      const [prefix, entry] = selected;
      if (entry.type !== "tree") throw authorityCorruptionError(`Git directory path is not a tree: ${prefix}`);
      return await directory(path, entry.oid);
    },
    async readSelection(selection: GitTreeSelection | null): Promise<GitSnapshot["paths"]> {
      const paths = new Map<string, TreeEntry>();
      const enumerate = async (path: string, oid: GitOid): Promise<void> => {
        for (const [parent, children] of indexTree(path, await list(oid, true), paths))
          pending.set(parent, Promise.resolve(children));
      };
      if (selection === null) await enumerate("", root);
      else {
        const subtrees = new Set(selection.subtrees);
        for (const path of new Set([GIT_FORMAT_PATH, ...(selection.paths ?? []), ...subtrees])) {
          const selected = await select(path);
          if (selected === undefined) continue;
          const [prefix, entry] = selected;
          paths.set(prefix, entry);
          if (prefix === path && subtrees.has(path) && entry.type === "tree") await enumerate(path, entry.oid);
        }
      }
      return paths;
    },
  };
}

export async function withGitDecodeChannel<Value>(
  repository: GitRepository,
  consume: (channel: GitDecodeChannel) => Value | PromiseLike<Value>,
): Promise<Value> {
  let active = true;
  const objects = new Map<GitOid, Promise<GitObjectResult>>();
  const trees = new Map<GitOid, ReturnType<typeof treeLoader>>();
  const pending = new Set<Promise<unknown>>();
  const own = <Result>(read: Promise<Result>): Promise<Result> => {
    pending.add(read);
    void read.then(
      () => pending.delete(read),
      () => pending.delete(read),
    );
    return read;
  };
  const assertActive = (): void => {
    if (!active) throw new Error("Git decode channel is closed");
  };
  const readObjects = async (oids: readonly GitOid[]): Promise<ReadonlyMap<GitOid, GitObjectResult>> => {
    assertActive();
    const unique = [...new Set(oids)];
    for (const oid of unique) gitObjectId(oid, "Git object");
    const uncached = unique.filter((oid) => !objects.has(oid));
    if (uncached.length > 0) {
      // Install every promise before starting IO so concurrent callers share the same batch.
      const batch = own(Promise.resolve().then(() => readObjectBatch(repository, uncached)));
      for (const oid of uncached)
        objects.set(
          oid,
          batch.then((results) => results.get(oid)!),
        );
    }
    return new Map(await Promise.all(unique.map(async (oid) => [oid, await objects.get(oid)!] as const)));
  };
  const treeAt = (root: GitOid) => {
    assertActive();
    gitObjectId(root, "Git tree");
    const load = trees.get(root) ?? treeLoader(repository, root);
    trees.set(root, load);
    return load;
  };
  const channel = {
    [gitDecodeChannelBrand]: true,
    readObjects: (oids) => own(readObjects(oids)),
    readRef: async (ref) => {
      assertActive();
      return await own(readRef(repository, ref));
    },
    readTreeSelection: async (root, selection) => await own(treeAt(root).readSelection(selection)),
    readDirectory: async (root, path) => await own(treeAt(root).readDirectory(path)),
  } satisfies GitDecodeChannel;
  let failure: unknown[] = [];
  try {
    return await consume(channel);
  } catch (error) {
    failure = [error];
    throw error;
  } finally {
    active = false;
    const retired = await Promise.allSettled(pending);
    objects.clear();
    trees.clear();
    const failures = new Set(retired.flatMap((read) => (read.status === "rejected" ? [read.reason] : [])));
    if (failure.length > 0) failures.delete(failure[0]);
    if (failures.size > 0)
      throw new AggregateError([...failure, ...failures], "Git read scope failed while awaiting outstanding reads", {
        cause: failure[0],
      });
  }
}

function commitTree(result: GitObjectResult, commit: GitOid): GitOid {
  if (result.kind === "missing") throw authorityCorruptionError(`Git state commit is missing: ${commit}`);
  if (result.type !== "commit") throw authorityCorruptionError(`Git state ref does not name a commit: ${commit}`);
  const newline = result.bytes.indexOf(0x0a);
  if (newline < 0) throw authorityCorruptionError(`Git state commit has no headers: ${commit}`);
  const firstLine = result.bytes.subarray(0, newline).toString("utf8");
  if (!firstLine.startsWith("tree ")) throw authorityCorruptionError(`Git state commit has no root tree: ${commit}`);
  return gitObjectId(firstLine.slice("tree ".length), "Git state tree");
}

/** A present non-blob authority is corruption, never a silent skip. */
export async function readBlobResults(
  channel: GitDecodeChannel,
  oids: readonly GitOid[],
): Promise<ReadonlyMap<GitOid, GitBlobResult>> {
  const objects = await channel.readObjects(oids);
  const blobs = new Map<GitOid, GitBlobResult>();
  for (const [oid, object] of objects) {
    if (object.kind === "present" && object.type !== "blob")
      throw authorityCorruptionError(`Git object is not a blob: ${oid}`);
    blobs.set(oid, object.kind === "missing" ? object : { kind: "present", bytes: object.bytes });
  }
  return blobs;
}

async function observeEpoch<Value>(
  repository: GitRepository,
  channel: GitDecodeChannel,
  selection: GitTreeSelection | null,
  consume: (observation: GitReadObservation) => Value | PromiseLike<Value>,
): Promise<Value> {
  let active = true;
  const refs = new Map<string, Promise<GitOid | null>>();
  const assertActive = (): void => {
    if (!active) throw new Error("Git read observation is closed");
  };
  const resolveRef = async (ref: string): Promise<GitOid | null> => {
    assertActive();
    const resolved = refs.get(ref) ?? channel.readRef(ref);
    refs.set(ref, resolved);
    return resolved;
  };
  try {
    for (const path of [...(selection?.paths ?? []), ...(selection?.subtrees ?? [])]) validPath(path);
    const commit = await resolveRef(GIT_REF);
    const tree = commit === null ? null : commitTree((await channel.readObjects([commit])).get(commit)!, commit);
    const paths = tree === null ? new Map() : await channel.readTreeSelection(tree, selection);
    const observation = {
      [gitReadObservationBrand]: true,
      repository,
      snapshot: { commit, tree, paths },
      selectPaths: async (requested) => {
        assertActive();
        return tree === null ? paths : channel.readTreeSelection(tree, { paths: requested });
      },
      readDirectory: async (path) => {
        assertActive();
        return tree === null ? paths : await channel.readDirectory(tree, path);
      },
      readObjects: async (oids) => {
        assertActive();
        return await channel.readObjects(oids);
      },
      readBlobs: async (oids) => {
        assertActive();
        return await readBlobResults(channel, oids);
      },
      resolveRef,
    } satisfies GitReadObservation;
    if (commit !== null) {
      const format = paths.get(GIT_FORMAT_PATH);
      if (format === undefined) throw authorityCorruptionError(`Git is missing ${GIT_FORMAT_PATH}`);
      if (format.type !== "blob") throw authorityCorruptionError(`Git format is not a blob: ${GIT_FORMAT_PATH}`);
      const result = (await observation.readBlobs([format.oid])).get(format.oid);
      if (result?.kind !== "present" || result.bytes.toString("utf8") !== GIT_FORMAT_BYTES)
        throw authorityCorruptionError(`Git format is not current: ${GIT_FORMAT_PATH}`);
    }
    return await consume(observation);
  } finally {
    active = false;
    refs.clear();
  }
}

export function withGitReadObservation<Value>(
  repository: GitRepository,
  channel: GitDecodeChannel,
  consume: (observation: GitReadObservation) => Value | PromiseLike<Value>,
): Promise<Value> {
  return observeEpoch(repository, channel, null, consume);
}

export function withGitTargetedReadObservation<Value>(
  repository: GitRepository,
  channel: GitDecodeChannel,
  selection: GitTreeSelection,
  consume: (observation: GitReadObservation) => Value | PromiseLike<Value>,
): Promise<Value> {
  return observeEpoch(repository, channel, selection, consume);
}
