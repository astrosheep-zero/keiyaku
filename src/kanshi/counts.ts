import { formatZodError, isKeiyakuError, KeiyakuError } from "../errors.js";
import { z } from "zod";
import { countCallerRunningAkuma, countRunningAkuma } from "../akuma/akuma.js";
import { akumaCallerSchema } from "../akuma/caller.js";
import { observeDebtBoard } from "../debt/operations.js";
import {
  withGitDecodeChannel,
  withGitTargetedReadObservation,
  type GitReadObservation,
} from "../git/read-observation.js";
import { scopeForRepo, type Repo } from "../library/repo.js";
import { readContractCount } from "../protocol/read/status.js";
import { World, type WorldRoot } from "../world.js";
import type { ObservationSection } from "./report.js";
import type { KanshiCoordinates } from "./read.js";

export type KanshiCountsReport = Readonly<{
  root: WorldRoot | null;
  observedAt: string;
  akuma: ObservationSection<number>;
  contracts: ObservationSection<number>;
  debts: ObservationSection<number>;
}>;

const countsOptionsSchema = z.strictObject({ akumaCaller: akumaCallerSchema.nullable().exactOptional() }).readonly();
/** Omit akumaCaller for exact World totals; null marks only that section unavailable. */
export type KanshiCountsOptions = z.output<typeof countsOptionsSchema>;

const absent = { kind: "absent" } as const;

function failure(error: unknown): Extract<ObservationSection<never>, { kind: "failed" }> {
  const text = (error instanceof Error ? error.message : String(error)).replaceAll(/\s+/gu, " ").trim();
  return {
    kind: "failed",
    failure: {
      message: text.length <= 240 ? text : `${text.slice(0, 239)}…`,
      ...(isKeiyakuError(error, "debt-authority-corruption") && error.coordinate !== undefined
        ? { coordinate: error.coordinate }
        : {}),
    },
  };
}

async function section<Value>(read: () => Value | Promise<Value>): Promise<ObservationSection<Value>> {
  try {
    return await read();
  } catch (error) {
    return failure(error);
  }
}

function contractSection<Value>(repo: Repo | undefined, read: (at: GitReadObservation) => Value | Promise<Value>) {
  if (repo === undefined) return Promise.resolve(absent);
  const scope = scopeForRepo(repo);
  return section(() =>
    withGitDecodeChannel(scope, (channel) =>
      withGitTargetedReadObservation(scope, channel, { subtrees: ["contracts/active"] }, read),
    ),
  );
}

async function worldSections<A, D>(
  world: WorldRoot | null,
  akumas: (world: WorldRoot) => Promise<A>,
  debts: (world: WorldRoot) => Promise<D>,
): Promise<readonly [ObservationSection<A>, ObservationSection<D>]> {
  if (world === null) return [absent, absent];
  try {
    if (!(await World.established(world))) return [absent, absent];
  } catch (error) {
    const failed = failure(error);
    return [failed, failed];
  }
  return Promise.all([section(() => akumas(world)), section(() => debts(world))]);
}

export async function kanshiCounts(
  input: KanshiCoordinates,
  options: KanshiCountsOptions = {},
): Promise<KanshiCountsReport> {
  const parsed = countsOptionsSchema.safeParse(options);
  if (!parsed.success)
    throw new KeiyakuError("invalid-input", `Invalid Kanshi counts options: ${formatZodError(parsed.error)}`);
  const { akumaCaller } = parsed.data;
  const world = input.world === null ? null : await World.prove(input.world);
  const observedAt = new Date().toISOString();
  const [contracts, [akuma, debts]] = await Promise.all([
    contractSection(input.repo, readContractCount),
    worldSections(
      world,
      async (world) => {
        if (akumaCaller === null) throw new Error("Akuma caller selection unavailable");
        return akumaCaller === undefined ? countRunningAkuma(world) : countCallerRunningAkuma(world, akumaCaller);
      },
      async (world) =>
        (await observeDebtBoard(world)).filter(
          ({ disposition }) => disposition === "ready" || disposition === "blocked",
        ).length,
    ),
  ]);
  return { root: world, observedAt, akuma, contracts, debts };
}
