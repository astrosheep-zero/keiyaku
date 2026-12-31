import { KeiyakuError } from "../errors.js";
import { akumaBirthSchema, akumaCallerKey, decodeAkumaCaller, type AkumaCaller } from "./caller.js";
import { readdir } from "node:fs/promises";
import { z } from "zod";
import { projectBoundedList, lifecycleSelection, type LifecycleSelection } from "../bounded-list.js";
import { akumaLifecycle } from "./heart/facts.js";
import type { WorldRoot } from "../world.js";
import { isCoordinateRunning, readCoordinateLife, rosterListRow } from "./akuma-observe.js";
export { readAkumaWork } from "./akuma-observe.js";
import { CURRENT_TURN_TAIL_LIMIT, isHeartAbsent, probeLeash, readSoul, upgradeHeartIfNeeded } from "./heart/index.js";
import {
  akumaIdFromDirectoryName,
  akumaIdSchema,
  akumaPaths,
  akumaRunRoot,
  parseAkumaId,
  pathsForAkumaId,
  type AkumaId,
  type AkumaPaths,
} from "./identity.js";
import { validateAkumaName } from "../identity/normalize.js";
import { timelineItemSchema } from "./projection.js";
import { statusWorkFields } from "./status-projection.js";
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
      caller?: AkumaCaller;
      surveillants?: readonly string[];
      warnings?: readonly string[];
    }>
  | Readonly<{
      kind: "unborn";
      id: AkumaId;
      life: "unborn" | "stillborn";
      diagnostic?: string;
    }>;
export type AkumaRosterPage = Readonly<{
  observedAt: string;
  rows?: readonly AkumaRosterRow[];
  more?: true;
}>;
export type AkumaBoardActivity = Readonly<{
  life: AkumaRosterRow["life"];
  activityAt?: string;
}>;
export type AkumaBoardPage = AkumaRosterPage &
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
    recent: z.array(timelineItemSchema).max(CURRENT_TURN_TAIL_LIMIT).readonly().exactOptional(),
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
    return (await upgradeHeartIfNeeded(paths, signal)) === "upgraded";
  } catch (error) {
    if (isHeartAbsent(error)) return false;
    throw error;
  }
}

export function reconcileAkumaHeart(world: WorldRoot, id: AkumaId, signal?: AbortSignal): Promise<boolean> {
  return reconcileHeart(pathsForAkumaId(world, id), signal);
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
  const errors: string[] = [];
  let upgradedHearts = 0;
  for (const outcome of outcomes) {
    if (outcome === true) upgradedHearts += 1;
    else if (typeof outcome === "string") errors.push(outcome);
  }
  const [first, ...rest] = errors;
  return {
    ...(upgradedHearts === 0 ? {} : { upgradedHearts }),
    ...(first === undefined ? {} : { errors: [first, ...rest] }),
  };
}

/**
 * One recognized coordinate's frozen caller edge, observed directly from Soul.
 * Absence is unborn evidence and unreadability is uncertainty, never absence.
 */
type SoulEdge =
  | Readonly<{ kind: "born"; caller: AkumaCaller | null }>
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "unreadable" }>;

async function observeSoulEdge({ id, paths }: KnownAkuma): Promise<SoulEdge> {
  try {
    const soul = await readSoul(paths);
    if (soul !== null && soul.id !== id) throw new Error("Akuma soul does not match its coordinate");
    return soul === null ? { kind: "absent" } : { kind: "born", caller: soul.caller ?? null };
  } catch {
    return { kind: "unreadable" };
  }
}

/**
 * One operation-local direct observation of every recognized caller edge. Soul
 * absence is unborn evidence, unreadability stays uncertainty, and nothing here
 * outlives the answer it serves.
 */
async function observeCallerEdges(
  members: readonly KnownAkuma[],
): Promise<Readonly<{ edges: ReadonlyMap<AkumaId, AkumaCaller | null>; unreadable: number }>> {
  const observed = await boundedMap(members, observeSoulEdge);
  const edges = new Map<AkumaId, AkumaCaller | null>();
  let unreadable = 0;
  observed.forEach((edge, index) => {
    const { id } = members[index]!;
    if (edge.kind === "born") edges.set(id, edge.caller);
    else if (edge.kind === "unreadable") unreadable += 1;
  });
  return { edges, unreadable };
}

/**
 * Read lifecycle rows for the given candidates in semantic activity order.
 * Every candidate is observed before the public bound applies: no file
 * timestamp proves semantic recency, so nothing is preordered or cut short.
 * `expectBorn` marks candidates whose Soul already proved birth in this
 * operation: an unborn-shaped lifecycle row then means the Heart was reclaimed
 * between those reads, so the row is omitted and leaves the extent uncertain
 * rather than being reported as a birth state.
 */
async function observeRows(
  rows: readonly KnownAkuma[],
  selection: LifecycleSelection | undefined,
  expectBorn = false,
): Promise<Readonly<{ rows: readonly AkumaRosterRow[]; skipped: number }>> {
  const loaded = await boundedMap(rows, async ({ id, paths }) => {
    try {
      return await rosterListRow(paths, id);
    } catch {
      return undefined;
    }
  });
  const selected: AkumaRosterRow[] = [];
  let skipped = 0;
  for (const row of loaded) {
    if (!row || (expectBorn && row.kind === "unborn")) {
      skipped += 1;
      continue;
    }
    const state = akumaLifecycle(row.life);
    if (selection === undefined ? state !== "settled" : selection === "all" || state === selection) selected.push(row);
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
  const byId = new Map(known.rows.map((row) => [row.id, row]));
  const candidates = (
    await boundedMap(known.rows, async (row) => {
      try {
        return (await probeLeash(row.paths)) === "held" ? row : null;
      } catch {
        return null;
      }
    })
  ).filter((row): row is KnownAkuma => row !== null);
  if (candidates.length === 0) return 0;
  const edges = new Map<AkumaId, AkumaCaller | null>();
  const rootKey = akumaCallerKey(caller);
  let frontier = candidates.map(({ id }) => id);
  const visited = new Set<AkumaId>(frontier);
  while (frontier.length > 0) {
    const observed = await boundedMap(frontier, (id) => observeSoulEdge(byId.get(id)!));
    const next: AkumaId[] = [];
    observed.forEach((edge, index) => {
      if (edge.kind !== "born") return;
      edges.set(frontier[index]!, edge.caller);
      const parent = edge.caller;
      if (
        parent !== null &&
        akumaCallerKey(parent) !== rootKey &&
        parent.kind === "akuma" &&
        parent.world === path &&
        byId.has(parent.akumaId) &&
        !visited.has(parent.akumaId)
      ) {
        visited.add(parent.akumaId);
        next.push(parent.akumaId);
      }
    });
    frontier = next;
  }
  const members = callerClosure(edges, caller, path);
  const running = await boundedMap(
    candidates.filter(({ id }) => members.has(id)),
    async ({ id, paths }) => {
      try {
        return (await isCoordinateRunning(paths, id)) ? 1 : 0;
      } catch {
        // Failed life does not erase the already proven Soul edge for descendants.
        return 0;
      }
    },
  );
  return running.reduce<number>((count, value) => count + value, 0);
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

/**
 * The caller closure follows only frozen Soul edges: the exact root coordinate,
 * then Akuma coordinates inside this selected World. Fork origin is not an edge.
 * Known identities deduplicate repeated and cyclic edges.
 */
function callerClosure(
  lineage: ReadonlyMap<AkumaId, AkumaCaller | null>,
  root: AkumaCaller,
  world: WorldRoot,
): ReadonlySet<AkumaId> {
  if (root.kind === "akuma" && root.world !== world) return new Set();
  const children = new Map<string, AkumaId[]>();
  for (const [akumaId, caller] of lineage) {
    if (caller === null) continue;
    const key = akumaCallerKey(caller);
    const siblings = children.get(key);
    if (siblings === undefined) children.set(key, [akumaId]);
    else siblings.push(akumaId);
  }
  const included = new Set<AkumaId>();
  const visited = new Set<string>();
  const queue: AkumaCaller[] = [root];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const caller = queue[cursor]!;
    const key = akumaCallerKey(caller);
    if (visited.has(key)) continue;
    visited.add(key);
    for (const akumaId of children.get(key) ?? []) {
      if (included.has(akumaId)) continue;
      included.add(akumaId);
      queue.push({ kind: "akuma", world, akumaId });
    }
  }
  return included;
}

/**
 * The caller closure across every Akuma name, before the requested one narrows
 * it. Only proven Soul edges join the tree; an unreadable recognized identity
 * stays separate uncertainty rather than guessed membership.
 */
async function callerCandidates(
  rows: readonly KnownAkuma[],
  root: AkumaCaller,
  world: WorldRoot,
  selected: string | undefined,
): Promise<Readonly<{ rows: readonly KnownAkuma[]; unreadable: number }>> {
  const { edges, unreadable } = await observeCallerEdges(rows);
  const closure = callerClosure(edges, root, world);
  return {
    unreadable,
    rows: rows.filter(
      (row) => closure.has(row.id) && (selected === undefined || parseAkumaId(row.id).akumaName === selected),
    ),
  };
}

/**
 * One caller-scoped answer from the same direct Soul evidence the running count
 * uses. A failed lifecycle read never erases a proven Soul edge, and unreadable
 * Souls leave honest extent uncertainty instead of an empty success.
 */
async function readCallerPage(
  path: WorldRoot,
  caller: AkumaCaller,
  selected: string | undefined,
  selection: LifecycleSelection | undefined,
): Promise<Readonly<{ rows: readonly AkumaRosterRow[]; skipped: number }>> {
  const known = await knownAkuma(path);
  const candidates = await callerCandidates(known.rows, caller, path, selected);
  const observed = await observeRows(candidates.rows, selection, true);
  return { rows: observed.rows, skipped: observed.skipped + candidates.unreadable };
}

/** One roster answer: empty rows and known completeness are both omissions. */
function rosterResult(observedAt: string, rows: readonly AkumaRosterRow[], more: boolean): AkumaRosterPage {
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
  const observed = await observeRows(known.rows, "all");
  const bounded = projectBoundedList(observed.rows, limit);
  const active = new Map<AkumaId, AkumaBoardActivity>();
  for (const row of observed.rows) {
    if (akumaLifecycle(row.life) === "settled") continue;
    const at = activityAt(row) ?? undefined;
    active.set(row.id, { life: row.life, ...(at === undefined ? {} : { activityAt: at }) });
  }
  return {
    ...rosterResult(observedAt, bounded.rows, bounded.hasMore),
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
