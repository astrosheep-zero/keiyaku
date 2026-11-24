import { authorityCorruptionError } from "./core/facts/errors.js";
import { isKeiyakuError } from "./errors.js";
import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { replaceFileDurably } from "./coordination/durable-file.js";
import { acquireSqliteTransactionLock } from "./coordination/sqlite-transaction-lock.js";
import { contractId, type ContractId } from "./core/facts/types.js";
import type { GitRepository } from "./git/process.js";
import { pathExists, registeredWorktreeNames } from "./git/repository.js";
import { worktreePath } from "./git/workspace.js";

// The original short Place vocabulary, in rotation order.
const PLACE_NAMES: readonly string[] =
  `atlantis hogwarts narnia neverland mordor shire olympus valhalla asgard hades camelot avalon utopia azkaban konoha
namek laputa tatooine stomach eyeball braincell appendix nostril armpit chineseroom catbox babel teapot blackhole
wormhole devnull localhost recyclebin bikeshed serverroom spawnpoint bossroom hiddenlevel warpzone styx limbo
purgatory penglai longgong nantianmen guimenguan naiheqiao backrooms bermuda upsidedown mindpalace pandorabox
friendzone comfortzone echochamber rabbithole ivorytower doghouse panicroom shoebox snowglobe dollhouse donuthole
dumpster blanketfort kotatsu fishbowl pokeball pineapple titanic disneyland ikea costco warppipe tetris minecraft ufo
catbus timemachine moonbox huaguoshan pansidong bellybutton sock spam downloads toilet blender toaster litterbox
kiddiepool beanbag vacuum elevator glovebox attic cloud wall can cup wc bean bus helicopter commandroom box jar pot
wok bowl bucket drawer sofa fridge microwave well ditch puddle tent cave shed garage basement balcony corner pigpen
henhouse excavator tank submarine treehouse igloo phonebooth mailbox doormat bathtub wardrobe quicksand tarpit
haystack manhole chimney dryer fittingroom lazysusan revolvingdoor minibar casino karaoke pinball funhouse burrito
dumpling hotpot bento teabag fortunecookie airlock escapepod hammock legroom sidequest lootbox gutter pawnshop
hermitcrab couchgap dumbwaiter petridish baggageclaim morgue ballpit clawmachine`.split(/\s+/u);

const LEGACY_PLACE_VERSION = 1;
const PLACE_VERSION = 2;
const PORTABLE_PLACE = /^[a-z][a-z0-9-]*$/u;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/u;
const placeAuthorityFence: unique symbol = Symbol("place-authority-fence");

export type Place = string & { readonly [placeBrand]: "Place" };
declare const placeBrand: unique symbol;

export type PlaceAppointment = Readonly<{ place: Place; contract: ContractId }>;
export type PlaceRegister = ReadonlyMap<ContractId, Place>;
type PlaceState = Readonly<{ register: PlaceRegister; lastUsed: string | undefined }>;
export type ManagedWorktreeAppointment =
  | Readonly<{ kind: "appointed"; place: Place; path: string }>
  | Readonly<{ kind: "unappointed" }>
  | Readonly<{ kind: "failed"; diagnostic: string }>;
export type PlaceAuthorityFence = Readonly<{ readonly [placeAuthorityFence]: true }>;

function placePaths(repository: GitRepository): Readonly<{ authority: string; lock: string }> {
  return {
    authority: join(repository.commonDirectory, "keiyaku", "places.json"),
    lock: join(repository.commonDirectory, "keiyaku", "locks", "places.sqlite"),
  };
}

export function placeRegisterPath(repository: GitRepository): string {
  return placePaths(repository).authority;
}

function isPortablePlace(value: string): boolean {
  return PORTABLE_PLACE.test(value) && !WINDOWS_RESERVED.test(value);
}

export function place(value: string): Place {
  if (!isPortablePlace(value)) throw new TypeError(`Place is not canonical: ${value}`);
  return value as Place;
}

function encodePlaceState({ register, lastUsed }: PlaceState): string {
  const entries = [...register].sort(([, left], [, right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  const appointments = Object.fromEntries(entries.map(([contract, place]) => [place, contract]));
  const record =
    lastUsed === undefined
      ? { version: LEGACY_PLACE_VERSION, appointments }
      : { version: PLACE_VERSION, appointments, lastUsed };
  return `${JSON.stringify(record)}\n`;
}

function placeCorruption(path: string, message: string, cause?: unknown): never {
  throw authorityCorruptionError(`${message}: ${path}`, cause === undefined ? {} : { cause });
}

function decodePlaceState(path: string, bytes: string): PlaceState {
  let value: unknown;
  try {
    if (!bytes.endsWith("\n") || bytes.slice(0, -1).includes("\n")) {
      placeCorruption(path, "Place file is not one canonical JSON line");
    }
    value = JSON.parse(bytes);
  } catch (error) {
    if (isKeiyakuError(error, "authority-corruption")) throw error;
    return placeCorruption(path, "invalid Place JSON", error);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    placeCorruption(path, "Place file must be an object");
  }
  const record = value as Record<string, unknown>;
  let lastUsed: string | undefined;
  if (record.version === PLACE_VERSION) {
    if (typeof record.lastUsed !== "string" || !isPortablePlace(record.lastUsed)) {
      placeCorruption(path, "Place rotation cursor is invalid");
    }
    lastUsed = record.lastUsed;
  } else if (record.version !== LEGACY_PLACE_VERSION) {
    placeCorruption(path, "Place file version is unsupported");
  }
  if (typeof record.appointments !== "object" || record.appointments === null || Array.isArray(record.appointments)) {
    placeCorruption(path, "Place appointments must be an object");
  }
  const relation = new Map<ContractId, Place>();
  const contracts = new Set<ContractId>();
  for (const [rawPlace, rawContract] of Object.entries(record.appointments as Record<string, unknown>)) {
    if (typeof rawContract !== "string") placeCorruption(path, "Place appointment must be a ContractId");
    try {
      const appointed = contractId(rawContract);
      if (contracts.has(appointed)) placeCorruption(path, "Place file has duplicate Contract appointment");
      contracts.add(appointed);
      relation.set(appointed, place(rawPlace));
    } catch (error) {
      return placeCorruption(path, "Place appointment is invalid", error);
    }
  }
  const state = { register: relation, lastUsed };
  if (encodePlaceState(state) !== bytes) placeCorruption(path, "Place bytes are not canonical");
  return state;
}

async function readPlaceState(path: string): Promise<Readonly<{ state: PlaceState; bytes?: string }>> {
  try {
    const bytes = await readFile(path, "utf8");
    return { state: decodePlaceState(path, bytes), bytes };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { state: { register: new Map(), lastUsed: undefined } };
    throw error;
  }
}

export async function readPlaceRegister(repository: GitRepository): Promise<PlaceRegister> {
  return (await readPlaceState(placeRegisterPath(repository))).state.register;
}

export function appointmentFor(register: PlaceRegister, contract: ContractId): PlaceAppointment | undefined {
  const place = register.get(contract);
  return place === undefined ? undefined : { place, contract };
}

export async function withPlaceAuthorityFence<T>(
  repository: GitRepository,
  action: (fence: PlaceAuthorityFence) => T | Promise<T>,
): Promise<T> {
  const location = placePaths(repository);
  const held = await acquireSqliteTransactionLock({ path: location.lock, mode: "immediate" });
  try {
    return await action({ [placeAuthorityFence]: true });
  } finally {
    held.close();
  }
}

async function mutatePlaceState(
  repository: GitRepository,
  mutate: (state: PlaceState) => PlaceState | Promise<PlaceState>,
  fence?: PlaceAuthorityFence,
): Promise<PlaceRegister> {
  const update = async () => {
    const path = placeRegisterPath(repository);
    const { state, bytes } = await readPlaceState(path);
    const next = await mutate(state);
    const encoded = encodePlaceState(next);
    if (bytes !== encoded) {
      await mkdir(dirname(path), { recursive: true });
      await replaceFileDurably(path, encoded);
    }
    return next.register;
  };
  return fence === undefined ? await withPlaceAuthorityFence(repository, update) : await update();
}

async function firstUnoccupiedPlace(
  directory: string,
  lastUsed: string | undefined,
  occupied: ReadonlySet<string>,
): Promise<Readonly<{ candidate: Place; name: string }>> {
  const count = PLACE_NAMES.length;
  const start = lastUsed === undefined ? 0 : PLACE_NAMES.indexOf(lastUsed) + 1;
  for (let generation = 1n; ; generation += 1n) {
    for (let offset = 0; offset < count; offset += 1) {
      const name = PLACE_NAMES[(start + offset) % count]!;
      const candidate = place(generation === 1n ? name : `${name}${generation}`);
      if (!occupied.has(candidate) && !(await pathExists(join(directory, candidate)))) return { candidate, name };
    }
  }
}

export async function appointManagedWorktrees(
  repository: GitRepository,
  contracts: readonly ContractId[],
): Promise<PlaceRegister> {
  return await mutatePlaceState(repository, async (state) => {
    if (contracts.every((contract) => state.register.has(contract))) return state;
    const directory = worktreePath(repository, "");
    const occupied = new Set([...state.register.values(), ...(await registeredWorktreeNames(repository, directory))]);
    const register = new Map(state.register);
    let lastUsed = state.lastUsed;
    for (const contract of contracts) {
      if (register.has(contract)) continue;
      const { candidate, name } = await firstUnoccupiedPlace(directory, lastUsed, occupied);
      register.set(contract, candidate);
      occupied.add(candidate);
      lastUsed = name;
    }
    return { register, lastUsed };
  });
}

export async function releaseManagedWorktrees(
  repository: GitRepository,
  contracts: readonly ContractId[],
  fence?: PlaceAuthorityFence,
): Promise<void> {
  if (contracts.length === 0) return;
  const drop = new Set(contracts);
  await mutatePlaceState(
    repository,
    (state) => {
      if (!contracts.some((contract) => state.register.has(contract))) return state;
      const register = new Map(state.register);
      for (const contract of drop) register.delete(contract);
      return { ...state, register };
    },
    fence,
  );
}

async function regularFile(path: string): Promise<boolean> {
  const value = await lstat(path).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" ? undefined : Promise.reject(error),
  );
  if (value === undefined) return false;
  if (!value.isFile() || value.isSymbolicLink()) throw new Error(`Place custody is not a regular file: ${path}`);
  return true;
}

/** Remove only an already-empty Place authority. */
export async function nukeEmptyPlaceAuthority(repository: GitRepository, fence?: PlaceAuthorityFence): Promise<void> {
  const location = placePaths(repository);
  const [authorityPresent, lockPresent] = [await regularFile(location.authority), await regularFile(location.lock)];
  if (!authorityPresent && !lockPresent) return;

  const nuke = async () => {
    const current = await readPlaceRegister(repository);
    if (current.size !== 0) throw new Error("Place authority still has managed worktree appointments");
    if (await regularFile(location.authority)) await unlink(location.authority);
  };
  if (fence !== undefined) await nuke();
  else await withPlaceAuthorityFence(repository, nuke);
}

export async function readManagedWorktreeAppointment(
  repository: GitRepository,
  contract: ContractId,
  register?: PlaceRegister,
): Promise<ManagedWorktreeAppointment> {
  try {
    const snapshot = register ?? (await readPlaceRegister(repository));
    const appointed = appointmentFor(snapshot, contract);
    return appointed === undefined
      ? { kind: "unappointed" }
      : { kind: "appointed", place: appointed.place, path: worktreePath(repository, appointed.place) };
  } catch (error) {
    return { kind: "failed", diagnostic: error instanceof Error ? error.message : String(error) };
  }
}
