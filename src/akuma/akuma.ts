import { KeiyakuError } from "../errors.js";
import { fleetEntities } from "../attribution/index.js";
import { akumaBirthSchema, decodeAkumaCaller, type AkumaCaller } from "./caller.js";
import { readdir } from "node:fs/promises";
import { z } from "zod";
import { projectBoundedList, lifecycleSelection, type LifecycleSelection } from "../bounded-list.js";
import { akumaLifecycle } from "./heart/facts.js";
import type { WorldRoot } from "../world.js";
import { isCoordinateRunning, readCoordinateLife, rosterListRow } from "./akuma-observe.js";
import type { RosterWorkMode } from "./heart/index.js";
import { HeartAbsentError, reconcileHeartStorage } from "./heart/storage.js";
import {
  akumaIdFromDirectoryName,
  akumaIdSchema,
  akumaPaths,
  akumaRunRoot,
  pathsForAkumaId,
  type AkumaId,
  type AkumaPaths,
} from "./identity.js";
import { validateAkumaName } from "../identity/normalize.js";
import { timelineEntrySchema } from "./projection.js";
import { STATUS_SIGNAL_LIMIT, statusWorkFields, type CurrentWork } from "./status-projection.js";
import { boundedMap } from "./read-pool.js";

type BornLife = AkumaStatus["life"];

/** The lower owner's native roster row; public listing projects it. */
export type AkumaRosterRow =
  | Readonly<{
      kind: "born";
      id: AkumaId;
      life: BornLife;
      lifeAt?: string;
      lastActivityAt?: string;
      pending?: number;
      surveillants?: readonly string[];
      warnings?: readonly string[];
    }>
  | Readonly<{
      kind: "unborn";
      id: AkumaId;
      life: "unborn" | "stillborn";
      diagnostic?: string;
    }>;
export type AkumaBoardRow = AkumaRosterRow &
  Readonly<{
    work?: CurrentWork | Readonly<{ kind: "unavailable"; cause: unknown }>;
  }>;
export type AkumaRosterPage<Row extends AkumaRosterRow = AkumaRosterRow> = Readonly<{
  observedAt: string;
  rows?: readonly Row[];
  more?: true;
}>;
export type AkumaBoardActivity = Readonly<{
  life: AkumaRosterRow["life"];
  activityAt?: string;
}>;
export type AkumaBoardPage = AkumaRosterPage<AkumaBoardRow> &
  Readonly<{
    total?: number;
    skipped?: number;
    active: ReadonlyMap<AkumaId, AkumaBoardActivity>;
  }>;
/** The advanced complete roster: every recognized member and known completeness. */
export type AkumaCompleteList = Readonly<{
  kind: "akumas";
  observedAt: string;
  rows: readonly AkumaRosterRow[];
}>;

export type AkumaRosterInput = Readonly<{
  akumaName?: string;
  caller?: AkumaCaller;
  selection?: LifecycleSelection;
  limit?: number;
}>;

export const akumaStatusSchema = z
  .object({
    kind: z.literal("akuma"),
    id: akumaIdSchema,
    birth: akumaBirthSchema,
    life: z.enum(["running", "asleep", "stranded", "hung", "untidy", "killed"]),
    cwd: z.string(),
    provider: z.string(),
    model: z.string().exactOptional(),
    lastActivityAt: z.string().exactOptional(),
    ...statusWorkFields,
    surveillants: z.array(z.string().min(1)).readonly().exactOptional(),
    recent: z
      .array(timelineEntrySchema)
      .max(2 * (STATUS_SIGNAL_LIMIT + 1) + 1)
      .readonly()
      .exactOptional(),
    warnings: z.array(z.string()).nonempty().readonly().exactOptional(),
  })
  .strict()
  .readonly();
export type AkumaStatus = z.output<typeof akumaStatusSchema>;

/** One recognized Akuma directory under this World's run root. */
export type KnownAkuma = Readonly<{ id: AkumaId; paths: AkumaPaths }>;

function activityAt(row: AkumaRosterRow): string | null {
  if (row.kind === "unborn") return null;
  const lifeAt = row.lifeAt ?? null;
  const lastActivityAt = row.lastActivityAt ?? null;
  if (lifeAt === null) return lastActivityAt;
  if (lastActivityAt === null) return lifeAt;
  return lifeAt > lastActivityAt ? lifeAt : lastActivityAt;
}

function compareActivity(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left > right ? -1 : 1;
}

function compareRows(left: AkumaRosterRow, right: AkumaRosterRow): number {
  if ((left.life === "running") !== (right.life === "running")) return left.life === "running" ? -1 : 1;
  const activity = compareActivity(activityAt(left), activityAt(right));
  if (activity !== 0) return activity;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** Enumerate the recognized Akuma directories under this World's run root. */
export async function knownAkuma(
  path: WorldRoot,
  selected?: string,
): Promise<Readonly<{ runRoot: string; rows: readonly KnownAkuma[] }>> {
  const runRoot = akumaRunRoot(path);
  let names: string[];
  try {
    names = (await readdir(runRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { runRoot, rows: [] };
    throw error;
  }
  const rows: KnownAkuma[] = [];
  for (const name of names) {
    let physical: ReturnType<typeof akumaIdFromDirectoryName>;
    try {
      physical = akumaIdFromDirectoryName(name);
    } catch {
      // The run root can contain bytes not produced by Keiyaku. Preserve them.
      continue;
    }
    if (selected !== undefined && physical.akumaName !== selected) continue;
    rows.push({
      id: physical.id,
      paths: akumaPaths({ runRoot, akumaName: physical.akumaName, suffix: physical.suffix }),
    });
  }
  return { runRoot, rows };
}

export type HeartReconcileSummary = Readonly<{ upgradedHearts?: number; errors?: readonly [string, ...string[]] }>;

async function reconcileHeart(paths: AkumaPaths, signal?: AbortSignal): Promise<boolean> {
  try {
    return await reconcileHeartStorage(paths, signal);
  } catch (error) {
    if (!(error instanceof HeartAbsentError && error.path === paths.heart)) throw error;
    return false;
  }
}

export async function reconcileAkumaHeart(world: WorldRoot, id: AkumaId, signal?: AbortSignal): Promise<boolean> {
  return await reconcileHeart(pathsForAkumaId(world, id), signal);
}

export async function reconcileAkumaHearts(world: WorldRoot, signal?: AbortSignal): Promise<HeartReconcileSummary> {
  const { rows } = await knownAkuma(world);
  const outcomes = await boundedMap(rows, async ({ id, paths }) => {
    if (signal?.aborted) return false;
    try {
      return await reconcileHeart(paths, signal);
    } catch (error) {
      return `${id}: ${error instanceof Error ? error.message : String(error)}`;
    }
  });
  signal?.throwIfAborted();
  const upgradedHearts = outcomes.filter((outcome) => outcome === true).length;
  const [first, ...rest] = outcomes.filter((outcome) => typeof outcome === "string");
  return {
    ...(upgradedHearts === 0 ? {} : { upgradedHearts }),
    ...(first === undefined ? {} : { errors: [first, ...rest] }),
  };
}

/** Read only the selected candidates before ordering and bounding. */
async function observeRows(
  rows: readonly KnownAkuma[],
  selection: LifecycleSelection | undefined,
  workMode: RosterWorkMode = "never",
): Promise<Readonly<{ rows: readonly AkumaBoardRow[]; skipped: number }>> {
  const loaded = await boundedMap(rows, async ({ id, paths }) => {
    try {
      return await rosterListRow(paths, id, workMode);
    } catch {
      return undefined;
    }
  });
  const selected: AkumaBoardRow[] = [];
  let skipped = 0;
  for (const row of loaded) {
    if (!row) {
      skipped += 1;
      continue;
    }
    if (selection === undefined || selection === "all" || akumaLifecycle(row.life) === selection) selected.push(row);
  }
  selected.sort(compareRows);
  return { rows: selected, skipped };
}

/** Best-effort born life at the supplied coordinates, in input order. */
export function observeBornAkumaLives(
  world: WorldRoot,
  ids: readonly AkumaId[],
  signal?: AbortSignal,
): Promise<readonly (BornLife | undefined)[]> {
  return boundedMap(ids, async (id) => {
    signal?.throwIfAborted();
    try {
      const life = await readCoordinateLife(pathsForAkumaId(world, id), id);
      return life === "unborn" || life === "stillborn" ? undefined : life;
    } catch {
      return undefined;
    }
  });
}

/** Exact running count requires every recognized coordinate to be readable. */
export async function countRunningAkuma(path: WorldRoot): Promise<number> {
  const { rows } = await knownAkuma(path);
  const observations = await boundedMap(rows, async ({ id, paths }) => {
    try {
      return await isCoordinateRunning(paths, id);
    } catch (error) {
      return { error };
    }
  });
  let running = 0;
  for (const observed of observations) {
    if (typeof observed !== "boolean")
      throw new Error("Cannot classify every recognized Akuma", { cause: observed.error });
    if (observed) running++;
  }
  return running;
}

/** Readable running subset of the same frozen caller tree used by listing. */
export async function countCallerRunningAkuma(path: WorldRoot, caller: AkumaCaller): Promise<number> {
  const known = await knownAkuma(path);
  if (caller.kind === "akuma" && caller.world !== path) return 0;
  const candidates = await fleetCandidates(path, caller, known.rows);
  const running = await boundedMap(candidates, ({ id, paths }) => isCoordinateRunning(paths, id).catch(() => false));
  return running.filter(Boolean).length;
}

export function rosterInput(
  input: AkumaRosterInput | Readonly<{ akumaName?: string }>,
  allowLimit: boolean,
): Readonly<{ akumaName?: string; caller?: AkumaCaller; selection?: LifecycleSelection }> {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new KeiyakuError("invalid-input", "Akuma list input must be an object");
  const allowed = allowLimit ? ["akumaName", "caller", "selection", "limit"] : ["akumaName", "caller"];
  const unknown = Object.keys(input).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new KeiyakuError("invalid-input", `Akuma list input has unknown field: ${unknown}`);
  const caller = decodeAkumaCaller((input as AkumaRosterInput).caller);
  return {
    ...(input.akumaName === undefined ? {} : { akumaName: validateAkumaName(input.akumaName) }),
    ...(caller === undefined ? {} : { caller }),
    ...(allowLimit && "selection" in input && input.selection !== undefined
      ? { selection: lifecycleSelection(input.selection) }
      : {}),
  };
}

async function fleetCandidates(path: WorldRoot, caller: AkumaCaller, rows: readonly KnownAkuma[]) {
  const fleet = new Set(await fleetEntities(path, caller, "akuma"));
  return rows.filter(({ id }) => fleet.has(id));
}

async function readCallerPage(
  path: WorldRoot,
  caller: AkumaCaller,
  selected: string | undefined,
  selection: LifecycleSelection | undefined,
): Promise<Readonly<{ rows: readonly AkumaRosterRow[]; skipped: number }>> {
  const known = await knownAkuma(path, selected);
  return observeRows(await fleetCandidates(path, caller, known.rows), selection);
}

/** One roster answer: empty rows and known completeness are both omissions. */
function rosterResult<Row extends AkumaRosterRow>(
  observedAt: string,
  rows: readonly Row[],
  more: boolean,
): AkumaRosterPage<Row> {
  return {
    observedAt,
    ...(rows.length === 0 ? {} : { rows }),
    ...(more ? { more: true as const } : {}),
  };
}

/**
 * The bounded recent-activity roster: native membership, semantic order and
 * observed extent. A caller-scoped roster filters its World-local closure before
 * this same activity order and bound; World Alias context is attached above.
 */
export async function observeAkumaRoster(
  path: WorldRoot,
  limit: number,
  selected?: string,
  caller?: AkumaCaller,
  selection?: LifecycleSelection,
): Promise<AkumaRosterPage> {
  const observedAt = new Date().toISOString();
  if (caller !== undefined) {
    const page = await readCallerPage(path, caller, selected, selection);
    const bounded = projectBoundedList(page.rows, limit);
    return rosterResult(observedAt, bounded.rows, bounded.hasMore || page.skipped > 0);
  }
  const known = await knownAkuma(path, selected);
  const observed = await observeRows(known.rows, selection);
  const bounded = projectBoundedList(observed.rows, limit);
  return rosterResult(observedAt, bounded.rows, bounded.hasMore);
}

/** World board observation: bounded recent rows plus exact readable total and full non-settled index. */
export async function observeAkumaBoard(path: WorldRoot, limit: number): Promise<AkumaBoardPage> {
  const observedAt = new Date().toISOString();
  const known = await knownAkuma(path);
  const observed = await observeRows(known.rows, "all", "running");
  const bounded = projectBoundedList(observed.rows, limit);
  const visible = await boundedMap(bounded.rows, async (row): Promise<AkumaBoardRow> => {
    if (row.kind !== "born" || row.work !== undefined) return row;
    try {
      const detailed = await rosterListRow(pathsForAkumaId(path, row.id), row.id, "always");
      return detailed.kind === "born" ? detailed : row;
    } catch (cause) {
      return { ...row, work: { kind: "unavailable", cause } };
    }
  });
  const active = new Map<AkumaId, AkumaBoardActivity>();
  for (const [index, thin] of observed.rows.entries()) {
    const row = visible[index] ?? thin;
    if (akumaLifecycle(row.life) === "settled") continue;
    let at = activityAt(row) ?? undefined;
    if (row.life === "running" && row.work?.kind === "open") {
      const current = row.work.turnTiming?.lastActivityAt;
      if (current && (at === undefined || Date.parse(current) > Date.parse(at))) at = current;
    }
    active.set(row.id, { life: row.life, ...(at === undefined ? {} : { activityAt: at }) });
  }
  return {
    ...rosterResult(observedAt, visible, bounded.hasMore),
    ...(observed.rows.length === 0 ? {} : { total: observed.rows.length }),
    ...(observed.skipped === 0 ? {} : { skipped: observed.skipped }),
    active,
  };
}

/** The complete native roster for callers whose semantics require a frozen set. */
export async function readAkumaCompleteRoster(
  path: WorldRoot,
  input: Readonly<{ akumaName?: string; caller?: AkumaCaller }> = {},
): Promise<AkumaCompleteList> {
  const selection = rosterInput(input, false);
  const observedAt = new Date().toISOString();
  if (selection.caller !== undefined) {
    const page = await readCallerPage(path, selection.caller, selection.akumaName, "all");
    return { kind: "akumas", observedAt, rows: page.rows };
  }
  const known = await knownAkuma(path, selection.akumaName);
  return {
    kind: "akumas",
    observedAt,
    rows: (await observeRows(known.rows, "all")).rows,
  };
}
