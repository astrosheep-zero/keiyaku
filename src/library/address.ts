import { realpath, stat } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import { KeiyakuError, errorCategory } from "../errors.js";
import { readAliases } from "../alias/index.js";
import { readAkumaCompleteRoster } from "../akuma/akuma.js";
import { requireBornAkuma } from "../akuma/akuma-probe.js";
import { parseAkumaId, type AkumaId } from "../akuma/identity.js";
import {
  matchesAkumaGlob,
  parseReadableAkumaAlias,
  parseAkumaGlob,
  type AkumaAlias,
  type AkumaGlob,
} from "../identity/selector.js";
import { contractId } from "../core/facts/types.js";
import { withGitDecodeChannel } from "../git/read-observation.js";
import type { RepositoryScope } from "../protocol/operations.js";
import { readContractMembershipAt } from "../protocol/read/status.js";
import { World, type WorldRoot } from "../world.js";
import type { ContractResolution, ContractResolveInput } from "./contract-types.js";
import { nonblank, requireInput } from "./input.js";
import { readContractValue } from "./outcome.js";
import type { Repo } from "./repo.js";

export type AkumaAddressInput = Readonly<{
  akuma: string;
  repo?: Repo;
}>;

export type AkumaSetAddressInput = Readonly<{
  akuma: readonly string[];
}>;

type UncheckedAkumaAddressInput = Readonly<{ path: unknown; akuma: unknown }>;

export type AkumaAddressRefusal =
  | Readonly<{ kind: "akuma-alias-not-found"; alias: AkumaAlias }>
  | Readonly<{ kind: "invalid-akuma"; selector: string }>;

declare module "../errors.js" {
  interface KeiyakuError {
    readonly refusal?: AkumaAddressRefusal;
  }
  interface KeiyakuErrorOptions extends Pick<KeiyakuError, "refusal"> {}
}

export function akumaAddressError(refusal: AkumaAddressRefusal): KeiyakuError {
  return new KeiyakuError(
    refusal.kind === "invalid-akuma" ? "invalid-input" : "internal",
    refusal.kind === "akuma-alias-not-found"
      ? `unknown Akuma alias: ${refusal.alias}`
      : `invalid Akuma: ${refusal.selector}`,
    { code: "akuma-address", refusal: { ...refusal } },
  );
}

function parseAddress<Value>(selector: string, parse: (value: string) => Value): Value {
  try {
    return parse(selector);
  } catch (error) {
    if (errorCategory(error) !== "invalid-input") throw error;
    throw akumaAddressError({ kind: "invalid-akuma", selector });
  }
}

function parseAddressAlias(selector: string): AkumaAlias {
  return parseAddress(selector, parseReadableAkumaAlias);
}

function parseAddressId(selector: string): ReturnType<typeof parseAkumaId> {
  return parseAddress(selector, parseAkumaId);
}

/** Resolve one Akuma alias against World-local Alias authority without proving birth. */
export async function resolveAkumaAlias(world: WorldRoot | null, selector: string): Promise<AkumaId> {
  const alias = parseAddressAlias(selector);
  const resolved = world === null ? undefined : (await readAliases(world)).find((binding) => binding.alias === alias);
  return requireAlias(alias, resolved?.akumaId);
}

function requireAlias(alias: AkumaAlias, id: AkumaId | undefined): AkumaId {
  if (id === undefined) throw akumaAddressError({ kind: "akuma-alias-not-found", alias });
  return id;
}

export function selectAkuma(world: WorldRoot, selector: string): AkumaId | Promise<AkumaId> {
  return selector.startsWith("@") ? resolveAkumaAlias(world, selector) : parseAddressId(selector).id;
}

/** Creation's input edge has an opaque coordinate until World proves it. */
export async function addressAkuma({ path, akuma }: UncheckedAkumaAddressInput) {
  return await bornAkumaAt(await World.prove(nonblank(path, "path")), nonblank(akuma, "akuma"));
}

/** Resolve a selector and prove its birth once before the requested operation. */
export async function bornAkumaAt(path: WorldRoot, selector: string) {
  const id = await selectAkuma(path, selector);
  await requireBornAkuma(path, id);
  return { path, id };
}

type ParsedSetSelector =
  | Readonly<{ kind: "glob"; value: AkumaGlob }>
  | Readonly<{ kind: "alias"; value: AkumaAlias }>
  | Readonly<{ kind: "direct"; value: AkumaId }>;

function parseSetSelector(raw: string): ParsedSetSelector {
  const selector = nonblank(raw, "akuma selector");
  if (selector.includes("*")) return { kind: "glob", value: parseAkumaGlob(selector) };
  if (selector.startsWith("@")) return { kind: "alias", value: parseAddressAlias(selector) };
  return { kind: "direct", value: parseAddressId(selector).id };
}

type ResolvedAkumaSet = Readonly<{
  path: WorldRoot;
  /** The same set in the caller's selector order, for surfaces that name the selection as chosen. */
  orderedIds: readonly AkumaId[];
  /** Frozen expansion per selector, before cross-selector deduplication. */
  selections: readonly (readonly AkumaId[])[];
  explicit: ReadonlySet<AkumaId>;
}>;

export async function readAkumaSet(path: WorldRoot, raw: readonly string[]): Promise<ResolvedAkumaSet> {
  const selectors = raw.map(parseSetSelector);
  const roster = selectors.some(({ kind }) => kind === "glob") ? (await readAkumaCompleteRoster(path)).rows : [];
  const aliases = selectors.some(({ kind }) => kind === "alias")
    ? new Map((await readAliases(path)).map(({ alias, akumaId }) => [alias, akumaId]))
    : undefined;
  const explicit = new Set<AkumaId>();
  const selections = selectors.map((selector) => {
    if (selector.kind === "glob")
      return [...new Set(roster.filter(({ id }) => matchesAkumaGlob(selector.value, id)).map(({ id }) => id))];
    const id = selector.kind === "direct" ? selector.value : requireAlias(selector.value, aliases?.get(selector.value));
    explicit.add(id);
    return [id];
  });
  const orderedIds = [...new Set(selections.flat())];
  if (orderedIds.length === 0) throw new KeiyakuError("invalid-input", "Akuma selector snapshot is empty");
  return { path, orderedIds, selections, explicit };
}

export async function addressAkumaSet(path: WorldRoot, selectors: readonly string[]): Promise<ResolvedAkumaSet> {
  const resolved = await readAkumaSet(path, selectors);
  for (const id of resolved.explicit) await requireBornAkuma(path, id);
  return resolved;
}

export async function resolveContract(
  scope: RepositoryScope,
  input: ContractResolveInput,
): Promise<ContractResolution> {
  const values = requireInput(input, "Keis.resolve input", ["selector", "cwd"]);
  const selector = values.selector;
  if (selector !== undefined && typeof selector !== "string")
    throw new KeiyakuError("invalid-input", "selector must be a string");
  const suppliedCwd = values.cwd;
  if (suppliedCwd !== undefined && (typeof suppliedCwd !== "string" || !isAbsolute(suppliedCwd)))
    throw new KeiyakuError("invalid-input", "cwd must be an absolute directory coordinate");
  let cwd = scope.invocationWorktree;
  if (typeof suppliedCwd === "string") {
    try {
      cwd = await realpath(suppliedCwd);
      if (!(await stat(cwd)).isDirectory()) throw new TypeError("cwd must be a directory");
    } catch (cause) {
      throw new KeiyakuError("invalid-input", "cwd must be an absolute directory coordinate", { cause });
    }
  }
  if (selector !== undefined) {
    try {
      return { kind: "resolved", id: contractId(selector) };
    } catch (error) {
      return {
        kind: "refused",
        refusal: {
          kind: "invalid-selector",
          selector,
          diagnostic: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
  return resolveContractWorktree(scope, cwd);
}

export async function resolveContractWorktree(scope: RepositoryScope, cwd: string): Promise<ContractResolution> {
  const rows = await readContractValue(() =>
    withGitDecodeChannel(scope, (channel) => readContractMembershipAt(scope, channel)),
  );
  const candidates = rows.filter(
    ({ phase, workspace }) => phase === "bound" && workspace.kind === "present" && normalize(workspace.path) === cwd,
  );
  if (candidates.length === 1) return { kind: "resolved", id: candidates[0]!.id };
  return {
    kind: "refused",
    refusal: candidates.length === 0 ? { kind: "no-contextual-match", cwd } : { kind: "ambiguous-selector", cwd },
  };
}
