import { akumaNotBornError } from "../akuma/akuma-errors.js";
import { isKeiyakuError, KeiyakuError } from "../errors.js";
import { decodeHarnessOwner, harnessOwner, type Owner } from "@astrosheep/square";
import { readActorObservation } from "../akuma/heart/index.js";
import { pathsForAkumaId, type AkumaId } from "../akuma/identity.js";
import { readOrigin, type ExecutionAttribution } from "../attribution/index.js";
import { boundedDiagnostic } from "../settings.js";
import { readAliases } from "../alias/index.js";
import { resolveContractWorktree } from "./address.js";
import { Repo, scopeForRepo } from "./repo.js";
import { dispatchAssociations } from "./selection.js";
import { akumaCallerSchema, decodeAkumaCaller, type AkumaCaller } from "../akuma/caller.js";
import { World, type WorldRoot } from "../world.js";
import type { ContractId } from "../core/facts/types.js";

export type InvocationExecution = Readonly<{ provider?: string; model?: string; effort?: string }>;

const executionFields = ["provider", "model", "effort"] as const;

function cleanExecutionValue(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return undefined;
  return value.trim() || undefined;
}

export function validateInvocationExecution(value: unknown): InvocationExecution {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("execution must be an object");
  const record = value as Record<string, unknown>;
  if (
    Reflect.ownKeys(record).some(
      (key) => typeof key !== "string" || !executionFields.includes(key as (typeof executionFields)[number]),
    )
  )
    throw new Error("execution contains an unknown field");
  const result: { provider?: string; model?: string; effort?: string } = {};
  for (const field of executionFields) {
    if (!Object.hasOwn(record, field)) continue;
    const cleaned = cleanExecutionValue(record[field]);
    if (cleaned === undefined)
      throw new Error(`execution ${field} must be a nonblank string without control characters`);
    result[field] = cleaned;
  }
  return Object.freeze(result);
}

export function executionAttributionFromEnvironment(
  environment: NodeJS.ProcessEnv,
  explicit?: InvocationExecution,
): InvocationExecution {
  const actor = environment.KEIYAKU_ACTOR_ID !== undefined && environment.KEIYAKU_ACTOR_WORLD !== undefined;
  const result: { provider?: string; model?: string; effort?: string } = {};
  for (const field of executionFields) {
    const prefix = actor ? "ACTOR" : "CALLER";
    const inherited =
      actor || explicit === undefined
        ? cleanExecutionValue(environment[`KEIYAKU_${prefix}_${field.toUpperCase()}`])
        : undefined;
    const value = explicit?.[field] ?? inherited;
    if (value !== undefined) result[field] = value;
  }
  return Object.freeze(result);
}

/** Select attribution at the submitting edge; no host or artifact lookup. */
export function deliveryOwner(environment: NodeJS.ProcessEnv, owner?: Owner): Owner | undefined {
  const explicit = environment.KEIYAKU_INITIATOR?.trim();
  if (explicit) return explicit as Owner;
  if (owner !== undefined) return owner;
  if (environment.CLAUDE_CODE_CHILD_SESSION === "1" && !environment.CLAUDE_CODE_SESSION_ID?.trim()) return undefined;
  const coordinates = [
    ["CLAUDE_CODE_SESSION_ID", "claude-code"],
    ["CODEX_THREAD_ID", "codex"],
    ["OPENCODE_SESSION_ID", "opencode"],
    ["PI_SESSION_ID", "pi"],
    ["ANTIGRAVITY_CONVERSATION_ID", "antigravity"],
  ].flatMap(([variable, channel]) => {
    const session = environment[variable!]?.trim();
    return session ? [{ channel: channel!, session }] : [];
  });
  if (coordinates.length > 1) return undefined;
  const paseo = environment.PASEO_AGENT_ID?.trim();
  const coordinate = coordinates[0] ?? (paseo ? { channel: "paseo", session: paseo } : undefined);
  return coordinate === undefined ? undefined : harnessOwner(coordinate);
}

function callerFromOwner(owner: Owner): AkumaCaller {
  const coordinate = decodeHarnessOwner(owner);
  // Only session-only native coordinates have an existing lineage representation.
  // Keep other Owners whole, especially agents sharing one harness session.
  if (
    coordinate !== undefined &&
    coordinate.agent === undefined &&
    ["pi", "codex", "claude-code", "opencode", "paseo", "antigravity"].includes(coordinate.channel)
  ) {
    const caller = akumaCallerSchema.safeParse({
      kind: "external",
      integration: coordinate.channel === "claude-code" ? "claude" : coordinate.channel,
      id: coordinate.session,
    });
    try {
      if (caller.success && harnessOwner(coordinate) === owner) return caller.data;
    } catch {
      // A valid opaque Owner need not be representable as a harness coordinate.
    }
  }
  return { kind: "external", integration: "square", id: owner };
}

/** Actor declarations win; a host Owner bypasses native environment decoding. */
export async function akumaCallerFromEnvironment(
  environment: NodeJS.ProcessEnv,
  owner?: Owner,
): Promise<AkumaCaller | undefined> {
  const id = environment.KEIYAKU_ACTOR_ID;
  const world = environment.KEIYAKU_ACTOR_WORLD;
  if ((id === undefined) !== (world === undefined)) {
    throw new KeiyakuError("invalid-input", "Akuma caller requires both KEIYAKU_ACTOR_ID and KEIYAKU_ACTOR_WORLD");
  }
  if (id !== undefined && world !== undefined) {
    const resolved = await World.resolve({ cwd: world, repositoryRoot: world });
    return decodeAkumaCaller({ kind: "akuma", akumaId: id, world: resolved.candidate });
  }
  if (owner !== undefined) return callerFromOwner(owner);
  const hosts = [
    { integration: "codex", variable: "CODEX_THREAD_ID", id: environment.CODEX_THREAD_ID },
    { integration: "pi", variable: "PI_SESSION_ID", id: environment.PI_SESSION_ID },
    { integration: "claude", variable: "CLAUDE_CODE_SESSION_ID", id: environment.CLAUDE_CODE_SESSION_ID },
    {
      integration: "antigravity",
      variable: "ANTIGRAVITY_CONVERSATION_ID",
      id: environment.ANTIGRAVITY_CONVERSATION_ID,
    },
  ].filter(({ id }) => id !== undefined && id !== "");
  if (hosts.length > 1) {
    throw new KeiyakuError(
      "invalid-input",
      `Ambiguous native host caller: ${hosts.map(({ variable }) => variable).join(", ")}`,
    );
  }
  if (hosts[0]) return decodeAkumaCaller({ kind: "external", integration: hosts[0].integration, id: hosts[0].id });
  const external = environment.KEIYAKU_EXTERNAL_CALLER;
  if (external === undefined) return undefined;
  const colon = external.indexOf(":");
  if (colon < 0) throw new KeiyakuError("invalid-input", "KEIYAKU_EXTERNAL_CALLER must be <integration>:<id>");
  return decodeAkumaCaller({ kind: "external", integration: external.slice(0, colon), id: external.slice(colon + 1) });
}

export async function bestEffortProvenance(
  environment: NodeJS.ProcessEnv,
  identity?: Readonly<{ owner: Owner; execution?: InvocationExecution }>,
): Promise<ExecutionAttribution & Readonly<{ caller?: AkumaCaller }>> {
  const caller = await akumaCallerFromEnvironment(environment, identity?.owner).catch(() => undefined);
  return {
    ...(caller === undefined ? {} : { caller }),
    ...executionAttributionFromEnvironment(environment, identity?.execution),
  };
}

type WhoamiCoordinates = Readonly<{ cwd: string; repo?: Repo; world: WorldRoot | null }>;
type Unavailable = Readonly<{ kind: "unavailable"; diagnostic: string }>;
type CallerFact =
  | Readonly<{ kind: "akuma"; world: WorldRoot; akumaId: AkumaId }>
  | Readonly<{ kind: "external"; id: string }>;
function callerFact(caller: AkumaCaller): CallerFact {
  return caller.kind === "akuma" ? caller : { kind: "external", id: `${caller.integration}:${caller.id}` };
}
export type WhoamiFacts = Readonly<{
  self: CallerFact | Readonly<{ kind: "none" }> | Readonly<{ kind: "invalid"; diagnostic: string }>;
  world?: WorldRoot;
  initiator?: string | Unavailable;
  contextContract?: ContractId | Readonly<{ kind: "ambiguous" }> | Unavailable;
  aliases?: readonly string[];
  cwd?: string;
  warnings?: readonly string[];
  provider?: string;
  model?: string;
  dispatchContract?: ContractId;
  birthCaller?: CallerFact | Readonly<{ kind: "unknown" }>;
  forkOrigin?: AkumaId;
  profileUnavailable?: string;
}>;

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function selfFrom(environment: NodeJS.ProcessEnv, explicit?: Owner): Promise<WhoamiFacts["self"]> {
  try {
    const caller = await akumaCallerFromEnvironment(environment, explicit);
    return caller === undefined ? { kind: "none" } : callerFact(caller);
  } catch (error) {
    return { kind: "invalid", diagnostic: reason(error) };
  }
}

async function contextualContract(
  coordinates: WhoamiCoordinates,
  world: WorldRoot | null,
): Promise<WhoamiFacts["contextContract"]> {
  if (world === null || coordinates.repo === undefined) return undefined;
  try {
    const result = await resolveContractWorktree(scopeForRepo(coordinates.repo), coordinates.cwd);
    if (result.kind === "resolved") return result.id;
    return result.refusal.kind === "ambiguous-selector" ? { kind: "ambiguous" } : undefined;
  } catch (error) {
    return { kind: "unavailable", diagnostic: reason(error) };
  }
}

async function observeActor({ world, akumaId }: Extract<AkumaCaller, { kind: "akuma" }>) {
  try {
    const actor = await readActorObservation(pathsForAkumaId(world, akumaId), akumaId);
    if (actor === null) return { initiator: undefined, profileUnavailable: akumaNotBornError(akumaId).message };
    const { soul, initiator } = actor;
    const { origin } = soul;
    const { model } = soul.options;
    return {
      ...(initiator === undefined ? {} : { initiator }),
      provider: soul.provider.name,
      ...(model === undefined ? {} : { model }),
      cwd: soul.cwd,
      ...(origin.kind === "fork" ? { forkOrigin: origin.parent } : {}),
    };
  } catch (error) {
    const diagnostic = reason(error);
    return { initiator: { kind: "unavailable" as const, diagnostic }, profileUnavailable: diagnostic };
  }
}

async function observeBirthCaller(
  world: WorldRoot,
  akumaId: AkumaId,
  profilePresent: boolean,
): Promise<Pick<WhoamiFacts, "birthCaller"> & Readonly<{ warning?: string }>> {
  const unknown = profilePresent ? { birthCaller: { kind: "unknown" as const } } : {};
  try {
    const caller = (await readOrigin(world, akumaId))?.caller;
    return caller === undefined ? unknown : { birthCaller: callerFact(caller) };
  } catch (error) {
    return { ...unknown, warning: `attribution unavailable: ${boundedDiagnostic(error)}` };
  }
}

async function observeActorDispatch(world: WorldRoot, akumaId: AkumaId, repo?: Repo, gitPath?: string) {
  try {
    const actorRepo =
      repo?.root === world ? repo : await Repo.at(world, { ...(gitPath === undefined ? {} : { gitPath }) });
    return (await dispatchAssociations(actorRepo.root === world ? actorRepo : undefined, [akumaId])).get(akumaId)!;
  } catch (error) {
    if (isKeiyakuError(error, "no-git-world")) return { kind: "none" as const };
    return { kind: "failed" as const, diagnostic: reason(error) };
  }
}

export async function whoami(
  coordinates: WhoamiCoordinates,
  environment: NodeJS.ProcessEnv,
  owner?: Owner,
): Promise<WhoamiFacts> {
  const world = coordinates.world !== null && (await World.established(coordinates.world)) ? coordinates.world : null;
  const [self, contextContract] = await Promise.all([
    selfFrom(environment, owner),
    contextualContract(coordinates, world),
  ]);
  const facts: { -readonly [Key in keyof WhoamiFacts]: WhoamiFacts[Key] } = { self };
  if (world !== null && (self.kind !== "akuma" || self.world !== world)) facts.world = world;
  if (contextContract !== undefined) facts.contextContract = contextContract;
  if (self.kind !== "akuma") return facts;

  const { akumaId, world: actorWorld } = self;
  const { initiator, profileUnavailable, ...profile } = await observeActor(self);
  if (initiator !== undefined) facts.initiator = initiator;
  try {
    if (!(await World.established(actorWorld)))
      return { ...facts, profileUnavailable: "caller World is not established" };
  } catch (error) {
    return { ...facts, profileUnavailable: reason(error) };
  }

  const { warning, ...birth } = await observeBirthCaller(actorWorld, akumaId, profileUnavailable === undefined);
  const failures = warning === undefined ? [] : [warning];
  try {
    const aliases = (await readAliases(actorWorld)).filter((binding) => binding.akumaId === akumaId);
    if (aliases.length > 0) facts.aliases = aliases.map(({ alias }) => alias);
  } catch (error) {
    failures.push(reason(error));
  }
  const dispatch = await observeActorDispatch(actorWorld, akumaId, coordinates.repo, environment.KEIYAKU_GIT_PATH);
  if (dispatch.kind === "failed") failures.push(dispatch.diagnostic);
  else if (dispatch.kind === "associated") facts.dispatchContract = dispatch.contractId;
  if (profileUnavailable !== undefined) facts.profileUnavailable = profileUnavailable;
  if (failures.length > 0) facts.warnings = failures;
  return { ...facts, ...profile, ...birth };
}
