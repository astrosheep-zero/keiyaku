/** @architectureCompositionRoot */
import { KeiyakuError, errorCategory } from "../errors.js";
import { readAliases } from "../alias/index.js";
import { knownAkuma, readAkumaCompleteRoster } from "../akuma/akuma.js";
import { akumaAddressability, requireBornAkuma } from "../akuma/akuma-probe.js";
import { parseAkumaId, type AkumaId } from "../akuma/identity.js";
import {
  matchesAkumaGlob,
  parseReadableAkumaAlias,
  parseAkumaGlob,
  type AkumaAlias,
  type AkumaGlob,
} from "../identity/selector.js";
import { World, type WorldRoot } from "../world.js";
import { nonblank, requireInput } from "./input.js";
import type { Repo } from "./repo.js";

export type AkumaAddressInput = Readonly<{
  akuma: string;
  repo?: Repo;
}>;

export type AkumaSetAddressInput = Readonly<{
  akuma: readonly string[];
}>;

type UncheckedAkumaAddressInput = Readonly<{ path: unknown; akuma: unknown }>;
type UncheckedAkumaSetAddressInput = UncheckedAkumaAddressInput;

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

async function directId(path: WorldRoot, selector: string): Promise<AkumaId> {
  if (selector.startsWith("@")) {
    const alias = parseAddressAlias(selector);
    const resolved = (await readAliases(path)).find((binding) => binding.alias === alias)?.akumaId ?? null;
    if (resolved === null) throw akumaAddressError({ kind: "akuma-alias-not-found", alias });
    return resolved;
  }
  return parseAddressId(selector).id;
}

/** Resolve one Akuma alias against World-local Alias authority without proving birth. */
export async function resolveAkumaAlias(world: WorldRoot | null, selector: string): Promise<AkumaId> {
  const alias = parseAddressAlias(nonblank(selector, "selector"));
  if (world === null) throw akumaAddressError({ kind: "akuma-alias-not-found", alias });
  const resolved = (await readAliases(world)).find((binding) => binding.alias === alias)?.akumaId ?? null;
  if (resolved === null) throw akumaAddressError({ kind: "akuma-alias-not-found", alias });
  return resolved;
}

type AddressedAkuma = Readonly<{
  path: WorldRoot;
  id: AkumaId;
}>;

/** Resolve one selector and prove its birth through the native addressability owner. */
export async function addressAkuma(input: UncheckedAkumaAddressInput, forWrite = false): Promise<AddressedAkuma> {
  const values = requireInput(input, "Akuma address input", ["path", "akuma"]);
  const path = await World.prove(nonblank(values.path, "path"));
  const id = await directId(path, nonblank(values.akuma, "akuma"));
  await requireBornAkuma(path, id, forWrite);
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

function hasSelectorKind(selectors: readonly ParsedSetSelector[], kind: ParsedSetSelector["kind"]): boolean {
  return selectors.some((selector) => selector.kind === kind);
}

function addSelectorIds(
  selector: ParsedSetSelector,
  sources: Readonly<{
    rosterIds: readonly AkumaId[];
    aliases: ReadonlyMap<AkumaAlias, AkumaId>;
  }>,
  selected: Set<AkumaId>,
  explicit: Set<AkumaId>,
): void {
  if (selector.kind === "glob") {
    for (const id of sources.rosterIds) if (matchesAkumaGlob(selector.value, id)) selected.add(id);
    return;
  }
  if (selector.kind === "alias") {
    const id = sources.aliases.get(selector.value);
    if (id === undefined) throw akumaAddressError({ kind: "akuma-alias-not-found", alias: selector.value });
    selected.add(id);
    explicit.add(id);
    return;
  }
  selected.add(selector.value);
  explicit.add(selector.value);
}

type ResolvedAkumaSet = Readonly<{
  path: WorldRoot;
  /** The same set in the caller's selector order, for surfaces that name the selection as chosen. */
  orderedIds: readonly AkumaId[];
  /** Frozen expansion per selector, before cross-selector deduplication. */
  selections: readonly (readonly AkumaId[])[];
  explicit: ReadonlySet<AkumaId>;
}>;

type AkumaSetOptions = Readonly<{ forWrite?: boolean }>;

export async function readAkumaSet(
  input: UncheckedAkumaSetAddressInput,
  options: AkumaSetOptions = {},
): Promise<ResolvedAkumaSet> {
  const values = requireInput(input, "Akuma set address input", ["path", "akuma"]);
  if (!Array.isArray(values.akuma) || values.akuma.length === 0)
    throw new KeiyakuError("invalid-input", "akuma must be a nonempty selector array");
  const path = await World.prove(nonblank(values.path, "path"));
  const selectors = values.akuma.map(parseSetSelector);
  const rosterIds = hasSelectorKind(selectors, "glob")
    ? (await readAkumaCompleteRoster(path)).rows.map((row) => row.id)
    : [];
  if (options.forWrite && hasSelectorKind(selectors, "glob")) {
    // Keep the observed roster order; supported predecessors have no readable activity order yet.
    const observed = new Set(rosterIds);
    for (const { id } of (await knownAkuma(path)).rows) {
      if (observed.has(id) || !selectors.some((s) => s.kind === "glob" && matchesAkumaGlob(s.value, id))) continue;
      if ((await akumaAddressability(path, id)).kind === "needs-upgrade") rosterIds.push(id);
    }
  }
  const aliases = hasSelectorKind(selectors, "alias")
    ? new Map((await readAliases(path)).map((binding) => [binding.alias, binding.akumaId]))
    : new Map<AkumaAlias, AkumaId>();
  const selected = new Set<AkumaId>();
  const explicit = new Set<AkumaId>();
  const sources = { rosterIds, aliases };
  const selections = selectors.map((selector) => {
    const members = new Set<AkumaId>();
    addSelectorIds(selector, sources, members, explicit);
    for (const id of members) selected.add(id);
    return [...members];
  });
  if (selected.size === 0) throw new KeiyakuError("invalid-input", "Akuma selector snapshot is empty");
  return { path, orderedIds: [...selected], selections, explicit };
}

export async function addressAkumaSet(
  input: UncheckedAkumaSetAddressInput,
  options: AkumaSetOptions = {},
): Promise<ResolvedAkumaSet> {
  const resolved = await readAkumaSet(input, options);
  for (const id of resolved.explicit) await requireBornAkuma(resolved.path, id, options.forWrite);
  return resolved;
}
