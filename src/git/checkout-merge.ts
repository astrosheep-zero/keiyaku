import { constants } from "node:fs";
import { copyFile, mkdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gitObjectId } from "./identity.js";
import { executeGit, GitPlumbingError, withPrivateGitIndex, type GitRepository } from "./process.js";
import { decodeGitNameOnly, worktreeGitDirectory } from "./repository.js";
import { parseTreeEntries } from "./tree.js";

type Trees = Readonly<{ before: string; after: string; changes: readonly string[] | null }>;
type Git = (args: string[], input?: string) => Promise<Buffer>;

async function ordinaryTextMerge(git: Git, names: readonly string[]) {
  const attributes = ["merge", "filter", "working-tree-encoding", "ident"];
  const fields = decodeGitNameOnly(await git(["check-attr", "-z", ...attributes, "--", ...names]));
  if (fields.length !== names.length * attributes.length * 3) return false;
  const driver = (await git(["config", "--default=text", "--get", "merge.default"])).toString().trim();
  for (let i = 0; i < fields.length; i += 3) {
    const value = fields[i + 2];
    if (fields[i + 1] === "merge") {
      if (value !== "set" && (value === "unspecified" ? driver : value) !== "text") return false;
    } else if (value !== "unspecified" && value !== "unset") return false;
  }
  return true;
}

async function mergeEdits(git: Git, names: readonly string[], before: string, after: string) {
  if (!(await ordinaryTextMerge(git, names))) return;
  const entries = async (tree: string) => parseTreeEntries(await git(["ls-tree", "-z", tree, "--", ...names]));
  const base = await entries(before);
  const incoming = await entries(after);
  await git(["read-tree", before]);
  await git(["add", "--update", "--", ...names]);
  const local = gitObjectId((await git(["write-tree"])).toString().trim());
  const current = await entries(local);
  const merged: string[] = [];
  for (const name of names) {
    const old = base.get(name);
    const edit = current.get(name);
    const next = incoming.get(name);
    if (
      !old ||
      !edit ||
      !next ||
      !["100644", "100755"].includes(old.mode) ||
      old.mode !== edit.mode ||
      old.mode !== next.mode
    )
      return;
    // Never reinterpret transformed worktree bytes or delegate a conflict to a custom merge driver.
    const raw = await git(["hash-object", "--no-filters", "--", name]);
    if (raw.toString().trim() !== edit.oid) return;
    const oid = gitObjectId((await git(["merge-file", "--object-id", edit.oid, old.oid, next.oid])).toString().trim());
    if (!(await git(["cat-file", "--filters", `--path=${name}`, oid])).equals(await git(["cat-file", "blob", oid])))
      return;
    merged.push(`${next.mode} ${oid}\t${name}\0`);
  }
  await git(["read-tree", after]);
  await git(["update-index", "-z", "--index-info"], merged.join(""));
  const result = gitObjectId((await git(["write-tree"])).toString().trim());
  await git(["read-tree", local]);
  await git(["update-index", "-q", "--ignore-submodules", "--refresh"]);
  return { local, result, names };
}

// Hold Git's index lock across both updates. Only the unmodified candidate goes
// into the real index; Git checks and writes the merged worktree via its private index.
async function publish(
  repository: GitRepository,
  path: string,
  trees: Trees,
  git: Git,
  merge: { local: string; result: string; names: readonly string[] },
) {
  if (!trees.changes) throw new Error("checkout merge requires known changed paths");
  const index = join(await worktreeGitDirectory(repository, path), "index");
  const lock = index + ".lock";
  await copyFile(index, lock, constants.COPYFILE_EXCL);
  let published = false;
  try {
    const locked = (args: string[]) =>
      executeGit(repository, ["-C", path, "--literal-pathspecs", ...args], undefined, { GIT_INDEX_FILE: lock });
    await locked(["diff-index", "--cached", "--quiet", trees.before, "--", ...trees.changes]);
    await locked(["read-tree", "-i", "-m", trees.before, trees.after]);
    await git(["diff-files", "--quiet", "--", ...merge.names]);
    await git(["read-tree", "-m", "-u", merge.local, merge.result]);
    await git(["diff-index", "--quiet", merge.result, "--", ...trees.changes]);
    await rename(lock, index);
    published = true;
  } finally {
    if (!published) await unlink(lock);
  }
}

export async function carryCheckoutEdits(
  repository: GitRepository,
  path: string,
  trees: Trees,
  names: readonly string[],
  preview: boolean,
): Promise<boolean> {
  const { changes, before, after } = trees;
  if (!changes || changes.some((name) => /(^|\/)\.gitattributes$/u.test(name))) return false;
  return await withPrivateGitIndex(async (index) => {
    const objects = join(dirname(index.GIT_INDEX_FILE), "objects");
    await mkdir(objects);
    const environment = {
      ...index,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(repository.commonDirectory, "objects")),
      GIT_NO_REPLACE_OBJECTS: "1",
    };
    const git: Git = (args, input) =>
      executeGit(
        repository,
        ["-C", path, "--literal-pathspecs", "-c", "core.splitIndex=false", ...args],
        input,
        environment,
      );
    let merge: Awaited<ReturnType<typeof mergeEdits>>;
    try {
      merge = await mergeEdits(git, names, before, after);
      if (!merge) return false;
      await git(["read-tree", "-m", "-u", "--dry-run", merge.local, merge.result]);
    } catch (error) {
      repository.signal?.throwIfAborted();
      if (error instanceof GitPlumbingError && error.status !== null) return false;
      throw error;
    }
    if (!preview) await publish(repository, path, trees, git, merge);
    return true;
  });
}
