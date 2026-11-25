/** @architectureCompositionRoot */
import { rmdir } from "node:fs/promises";
import { resolve } from "node:path";
import { AkumaResetStopError, stopAkuma } from "../akuma/nuke.js";
import { GitResetStopError, nukeGit } from "../git/nuke.js";
import type { GitRepository } from "../git/process.js";
import { isOperationalFailure } from "../protocol/progress.js";
import { nukeDebt } from "../debt/operations.js";
import { World, type WorldRoot } from "../world.js";
import { requireInput, requireMarkdown } from "./input.js";
import { validated } from "./outcome.js";
import { errorCategory, KeiyakuError } from "../errors.js";

type ResetOwner = "akuma" | "git" | "debt" | "world";
export type ResetIssue =
  | Readonly<{ kind: "reset-owner-stopped"; owner: ResetOwner; diagnostic: string }>
  | Readonly<{ kind: "reset-residue"; diagnostic: string }>;
export type ResetCounts = Readonly<{ refs: number; worktrees: number; debts: number }>;
export type NukeInput = Readonly<{ world: WorldRoot; confirm?: string }>;
type ResetRemovals = Readonly<{ refs?: number; worktrees?: number; debts?: number; akumas?: number }>;
export type ResetReceipt =
  | Readonly<ResetRemovals & { kind: "reset"; warnings?: readonly string[] }>
  | Readonly<
      ResetRemovals & {
        kind: "failed";
        errors: readonly [string, ...string[]];
        retryable?: true;
        warnings?: readonly string[];
      }
    >;
export type NukeResult = ResetReceipt | Readonly<{ kind: "refused"; world: WorldRoot }>;
declare module "../errors.js" {
  interface KeiyakuError {
    readonly reset?: ResetReceipt;
  }
  interface KeiyakuErrorOptions {
    readonly reset?: ResetReceipt;
  }
}
type NukeGitOptions = Readonly<Pick<GitRepository, "onPrivateStateSeatContention" | "onPrivateStateSeatClose">>;

function operational(error: unknown): error is Error {
  return error instanceof AkumaResetStopError || error instanceof GitResetStopError || isOperationalFailure(error);
}

async function removeEmptyWorldMarker(world: WorldRoot): Promise<void> {
  try {
    await rmdir(resolve(world, ".keiyaku"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
  }
}

export function nukeKeiyaku(input: NukeInput): Promise<NukeResult> {
  return nukeWithGit(input);
}

/** Internal reset seam for observing Git custody in tests. */
export async function nukeWithGit(input: NukeInput, gitOptions?: NukeGitOptions): Promise<NukeResult> {
  const value = validated(() => {
    const values = requireInput(input, "nuke input", ["world", "confirm"]);
    return {
      world: requireMarkdown(values.world, "world"),
      confirm: values.confirm === undefined ? undefined : requireMarkdown(values.confirm, "confirm"),
    };
  });
  const world = await World.prove(value.world);
  if (value.confirm !== world) return { kind: "refused", world };

  const counts = { refs: 0, worktrees: 0, debts: 0, akumas: 0 };
  const attempted = new Set<"akuma" | "git" | "debt">();
  const warnings: string[] = [];
  const failures: { owner: ResetOwner; error: unknown }[] = [];
  const runOwner = async (owner: ResetOwner, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      failures.push({ owner, error });
    }
  };
  let deleteAkuma: (() => Promise<void>) | undefined;
  await runOwner("akuma", async () => {
    deleteAkuma = await stopAkuma(world, (removed) => {
      counts.akumas += removed;
    });
  });
  // No deletion owner starts without proof that live writers have stopped.
  if (deleteAkuma !== undefined) {
    await Promise.all([
      runOwner("akuma", async () => {
        attempted.add("akuma");
        await deleteAkuma!();
      }),
      runOwner("git", async () => {
        attempted.add("git");
        const result = await nukeGit(world, "git", gitOptions, (removed) => {
          counts.refs += removed.refs ?? 0;
          counts.worktrees += removed.worktrees ?? 0;
        });
        if (result.closeLag !== undefined) warnings.push(result.closeLag.diagnostic);
      }),
      runOwner("debt", async () => {
        attempted.add("debt");
        await nukeDebt(world, {
          onRemoved: (debts) => {
            counts.debts += debts;
          },
        });
      }),
    ]);
    await runOwner("world", () => removeEmptyWorldMarker(world));
  }
  const removed: { refs?: number; worktrees?: number; debts?: number; akumas?: number } = {};
  for (const key of ["refs", "worktrees", "debts", "akumas"] as const) {
    const owner = key === "debts" ? "debt" : key === "akumas" ? "akuma" : "git";
    if (counts[key] > 0 || (failures.length > 0 && attempted.has(owner))) removed[key] = counts[key];
  }
  const extra = { ...removed, ...(warnings.length === 0 ? {} : { warnings }) };
  if (failures.length === 0) return { kind: "reset", ...extra };
  const errors = failures.map(
    ({ owner, error }) => `${owner}: ${error instanceof Error ? error.message : String(error)}`,
  ) as [string, ...string[]];
  const unexpected = failures.find(({ error }) => !operational(error));
  const receipt: ResetReceipt = {
    kind: "failed",
    ...extra,
    errors,
    ...(unexpected === undefined ? { retryable: true } : {}),
  };
  if (unexpected !== undefined)
    throw new KeiyakuError(
      errorCategory(unexpected.error),
      unexpected.error instanceof Error ? unexpected.error.message : String(unexpected.error),
      { cause: unexpected.error, reset: receipt },
    );
  return receipt;
}
