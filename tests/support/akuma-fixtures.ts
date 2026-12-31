import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BodyLaunch, BodyLauncher } from "../../src/akuma/body-launch.js";
import type { driveAkumaBody } from "../../src/akuma/body.js";
import {
  HeldAkumaLeash,
  initializeHeart,
  finishBodyIfIdle,
  readHeart,
  recordTell as heartRecordTell,
  type Soul,
  type TimelineFact,
} from "../../src/akuma/heart/index.js";
import { recordAction } from "../../src/attribution/index.js";
import type { AkumaCaller } from "../../src/akuma/caller.js";
import { allocateAkumaDirectory, type AkumaPaths } from "../../src/akuma/identity.js";
import { withHeartTransaction } from "../../src/akuma/heart/storage.js";
import { World } from "../../src/world.js";

/** Explicitly refuse launches in scenarios that own no child or successor. */
export const noBodyLaunch: BodyLauncher = async () => { throw new Error("unexpected Body launch"); };

type AllocatedAkuma = Awaited<ReturnType<typeof allocateAkumaDirectory>>;
type ActivityFact = Extract<TimelineFact, { kind: "activity" }>;
type TurnEndFact = Extract<TimelineFact, { kind: "turn-end" }>;

/** Allocate one Akuma directory under a World root and initialize its Heart. */
export async function allocatedHeart(root: string, akumaName: string, draw: string) {
  const allocated = await allocateAkumaDirectory({ worldRoot: root, akumaName, draw: () => draw });
  await initializeHeart(allocated.paths);
  return allocated;
}

/** Allocate, initialize, and birth one direct-origin Soul under a caller-held leash. */
export async function bornDirectAkuma(
  input: Readonly<{
    root: string;
    akumaName: string;
    draw: string;
    createdAt: string;
    provider?: Soul["provider"];
    caller?: AkumaCaller;
  }>,
) {
  const allocated = await allocatedHeart(input.root, input.akumaName, input.draw);
  const soul: Soul = {
    id: allocated.id,
    akumaName: input.akumaName,
    provider: input.provider ?? { name: "codex-app-server", kind: "codex-app-server" },
    options: {},
    cwd: input.root,
    origin: { kind: "direct" },
    createdAt: input.createdAt,
  };
  const leash = (await HeldAkumaLeash.try(allocated.paths))!;
  try {
    await leash.birth(allocated.paths, soul);
    await fixtureOrigin(input.root, soul, input.caller);
    return { ...allocated, soul, leash };
  } catch (error) {
    leash.release();
    throw error;
  }
}

async function fixtureOrigin(root: string, soul: Soul, caller?: AkumaCaller) {
  if (caller === undefined) return;
  await recordAction(await World.at(root), {
    entityId: soul.id, action: soul.origin.kind === "fork" ? "fork" : "spawn", caller, at: soul.createdAt,
  });
}

/** Allocate, birth, and cleanly finish one Akuma with optional caller attribution. */
export async function bornLineageAkuma(
  input: Readonly<{
    root: string;
    akumaName: string;
    draw: string;
    createdAt: string;
    caller?: AkumaCaller;
    origin?: Soul["origin"];
  }>,
) {
  const allocated = await allocatedHeart(input.root, input.akumaName, input.draw);
  const leash = (await HeldAkumaLeash.try(allocated.paths))!;
  try {
    const soul: Soul = {
      id: allocated.id,
      akumaName: input.akumaName,
      provider: { name: "codex-app-server", kind: "codex-app-server" },
      options: {},
      cwd: input.root,
      origin: input.origin ?? { kind: "direct" },
      createdAt: input.createdAt,
    };
    if ((await leash.birth(allocated.paths, soul)) !== "born") throw new Error("fixture Soul was not born");
    await fixtureOrigin(input.root, soul, input.caller);
    const body = await leash.recordBody(allocated.paths, { leashTakenAt: input.createdAt });
    const finished = await finishBodyIfIdle(allocated.paths, { sequence: body.sequence, at: input.createdAt });
    if (finished.kind !== "finished") throw new Error("fixture body did not finish");
    return { ...allocated, soul };
  } finally {
    leash.release();
  }
}

/** Keep the data under test explicit; only the repeated carrier shape lives here. */
export function activityFact(
  sequence: number,
  turnSequence: number,
  at: string,
  event: ActivityFact["event"],
): ActivityFact {
  return { kind: "activity", sequence, turnSequence, at, event };
}

export function turnEndFact(
  sequence: number,
  turnSequence: number,
  completedAt: string,
  outcome: TurnEndFact["outcome"],
): TurnEndFact {
  return { kind: "turn-end", sequence, turnSequence, completedAt, outcome };
}

/** A fresh Heart-initialized World root with an allocated claude Akuma; the caller closes it. */
export async function heartFixture(prefix: string) {
  const root = await World.at(mkdtempSync(join(tmpdir(), prefix)));
  const allocated = await allocatedHeart(root, "claude", "1234abcd");
  return { root, allocated, close: () => rmSync(root, { recursive: true, force: true }) };
}

/** The shared direct-origin Soul basis for a Heart fixture; scenario time stays at the call site. */
export async function soulFixture(prefix: string) {
  const value = await heartFixture(prefix);
  const soul: Soul = {
    id: value.allocated.id,
    akumaName: "claude",
    description: "Claude fixture",
    provider: { name: "claude", kind: "claude-agent-sdk" },
    options: { model: "claude-sonnet-4-5", systemPrompt: "Be precise." },
    cwd: value.root,
    origin: { kind: "direct" },
    createdAt: "2026-08-08T00:00:00.000Z",
  };
  return { ...value, soul };
}

/** One born claude Body under a fresh Heart: the invariant direct-origin,
 * default-options life; createdAt is the scenario's exact time. */
export async function bornBody(root: string, suffix: string, createdAt: string) {
  const allocated = await allocatedHeart(root, "claude", suffix);
  const holder = (await HeldAkumaLeash.try(allocated.paths))!;
  await holder.birth(allocated.paths, {
    id: allocated.id,
    akumaName: "claude",
    provider: { name: "claude", kind: "claude-agent-sdk" },
    options: {},
    origin: { kind: "direct" },
    cwd: root,
    createdAt,
  });
  const body = await holder.recordBody(allocated.paths, { leashTakenAt: createdAt });
  return { allocated, holder, body };
}

/** Admit one scenario Tell through Heart; identity, body, and time stay explicit. */
export async function recordTell(
  paths: Parameters<typeof heartRecordTell>[0],
  tell: Readonly<{ id: string; body: string; recordedAt: string; initiator?: string }>,
) {
  return await heartRecordTell(paths, { kind: "tell", ...tell });
}

export async function insertLegacyPauseControl(paths: AkumaPaths, bodySequence: number, at: string): Promise<void> {
  await withHeartTransaction(paths, (database) => {
    database
      .prepare("INSERT OR REPLACE INTO control(kind, value_json, at) VALUES ('pause', ?, ?)")
      .run(JSON.stringify({ bodySequence }), at);
  });
}

/** One old-version schema row so an owner open can prove its hard refusal. */
export function seedLegacySchema(path: string, table: "akuma_schema" | "leash_schema", version: number): void {
  const database = new DatabaseSync(path);
  try {
    database.exec(
      `CREATE TABLE ${table}(singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL); INSERT INTO ${table} VALUES (1, ${version})`,
    );
  } finally {
    database.close();
  }
}

/** Run real prompt-free birth when needed, admit the fixture Tell, then drive its ordinary wake. */
export async function driveWithTell(
  launch: BodyLaunch,
  tell: string | Readonly<{ id?: string; body: string; initiator?: string }>,
  adapter: Parameters<typeof driveAkumaBody>[1],
  runtime: Parameters<typeof driveAkumaBody>[2] = {},
): ReturnType<typeof driveAkumaBody> {
  const { driveAkumaBody: driveBody } = await import("../../src/akuma/body.js");
  const { seed, birthSession: _session, birthInitiator: _initiator, ...wake } = launch;
  if (seed !== undefined) {
    await driveBody(launch, adapter, runtime);
    if ((await readHeart(launch.paths)).latestBody?.end !== "exited") {
      throw new Error("fixture birth did not settle cleanly");
    }
  }
  const input = typeof tell === "string" ? { body: tell } : tell;
  const admitted = await recordTell(launch.paths, {
    ...input,
    id: input.id ?? randomUUID(),
    recordedAt: runtime.now?.() ?? new Date().toISOString(),
  });
  if (admitted.kind !== "recorded") throw new Error("fixture Tell was not admitted");
  return await driveBody(wake, adapter, runtime);
}

/** A fresh birth launch with no provider input. */
export function claudeBodyLaunch(
  allocated: AllocatedAkuma,
  cwd: string,
  extra: Omit<BodyLaunch, "paths" | "seed"> = {},
  seed: Partial<Pick<NonNullable<BodyLaunch["seed"]>,
    "description" | "options" | "bare"
  >> = {},
): BodyLaunch {
  return {
    paths: allocated.paths,
    seed: {
      id: allocated.id,
      akumaName: "claude",
      provider: { name: "claude", kind: "claude-agent-sdk" },
      options: {},
      origin: { kind: "direct" },
      cwd,
      ...seed,
    },
    ...extra,
  };
}
