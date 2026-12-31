/** @architectureCompositionRoot */
import { isKeiyakuError } from "../errors.js";
import { gate, gateWord, type Gate, type JournalEntry } from "../core/facts/types.js";
import { EMPTY_WORKTREE_HOOKS, worktreeHooksFrom, type WorktreeHooks } from "../git/hooks.js";
import type { VerificationMode } from "../protocol/verify.js";
export type { VerificationMode };
import { type Settings, settingsError, settingsNamespaceFailure } from "../settings.js";
import type { KeisOptions } from "./contract-types.js";
import { requireInput } from "./input.js";
import { KeiyakuError, type ContractVerb } from "./outcome.js";

/** The one immutable Contract-local composition captured at construction. */
export type LocalContractCompositionCapture = Readonly<{
  settings?: Settings;
  onAdmittedFacts?: (operation: ContractVerb, facts: readonly JournalEntry[]) => Promise<void>;
}>;

/** One scoped Settings lookup: its native failure stays the cause of caller-invalid input. */
function settingsScopedFailure(error: unknown): never {
  if (isKeiyakuError(error, "settings")) throw new KeiyakuError("invalid-input", error.message, { cause: error });
  throw error;
}

/**
 * Hooks, freshness, and gate bundles are read from the captured Settings only at the operation
 * that consumes them. Bare core (omitted Settings) keeps empty hooks, false freshness, and
 * built-in gate words; a broken selected namespace fails before any admission.
 */
export function derivedHooks(composition: LocalContractCompositionCapture): WorktreeHooks {
  if (composition.settings === undefined) return EMPTY_WORKTREE_HOOKS;
  try {
    return worktreeHooksFrom({ settings: composition.settings });
  } catch (error) {
    return settingsScopedFailure(error);
  }
}

export function derivedFreshness(composition: LocalContractCompositionCapture): boolean {
  if (composition.settings === undefined) return false;
  try {
    const view = composition.settings.namespace("git");
    if (view.kind === "failed") settingsNamespaceFailure(composition.settings, view);
    for (const name of Object.keys(view.entries ?? {})) {
      if (name !== "requireBranchesToBeUpToDate") {
        throw settingsError(`git has unknown entry: ${name}`);
      }
    }
    const selected = view.entries?.requireBranchesToBeUpToDate;
    if (selected === undefined) return false;
    if (typeof selected.value !== "boolean") {
      throw settingsError("git.requireBranchesToBeUpToDate must be a boolean");
    }
    return selected.value;
  } catch (error) {
    return settingsScopedFailure(error);
  }
}

export function derivedVerificationMode(composition: LocalContractCompositionCapture): VerificationMode {
  if (composition.settings === undefined) return "optimistic";
  try {
    const view = composition.settings.namespace("verification");
    if (view.kind === "failed") settingsNamespaceFailure(composition.settings, view);
    for (const name of Object.keys(view.entries ?? {})) {
      if (name !== "mode") throw settingsError(`verification has unknown entry: ${name}`);
    }
    const selected = view.entries?.mode;
    if (selected === undefined) return "optimistic";
    if (selected.value !== "optimistic" && selected.value !== "strict") {
      throw settingsError('verification.mode must be "optimistic" or "strict"');
    }
    return selected.value;
  } catch (error) {
    return settingsScopedFailure(error);
  }
}

/** The two Settings-derived Contract policies one mutating operation may consume. */
export function derivedContractPolicy(composition: LocalContractCompositionCapture): Readonly<{
  hooks: WorktreeHooks;
  requireBranchesToBeUpToDate: boolean;
}> {
  return { hooks: derivedHooks(composition), requireBranchesToBeUpToDate: derivedFreshness(composition) };
}

export function gateNames(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new KeiyakuError("invalid-input", "gates must be an array");
  return value.map((item, index) => {
    if (typeof item !== "string") throw new KeiyakuError("invalid-input", `gates[${index}] must be a string`);
    return item;
  });
}

function gateValue(value: unknown, message: string, configured: boolean): Gate {
  if (!gateWord(value)) {
    if (configured) throw settingsError(message);
    throw new KeiyakuError("invalid-input", message, { cause: new TypeError(message) });
  }
  return gate(value);
}

function bundleGates(name: string, value: unknown): readonly Gate[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw settingsError(`gate group '${name}' must be an object`);
  }
  const bundle = value as Record<string, unknown>;
  if (bundle.kind !== "bundle") {
    throw settingsError(`gate group '${name}' has unsupported kind: ${String(bundle.kind)}`);
  }
  for (const field of Object.keys(bundle)) {
    if (field !== "kind" && field !== "gates") {
      throw settingsError(`gate group '${name}' has unknown field: ${field}`);
    }
  }
  if (!Array.isArray(bundle.gates)) throw settingsError(`gate group '${name}'.gates must be an array`);
  return bundle.gates.map((value) => gateValue(value, `gate group '${name}' contains an invalid gate word`, true));
}

/** Built-in words and configured bundles share validation, first-seen accumulation, and freezing. */
export function derivedGates(
  composition: LocalContractCompositionCapture,
  names: readonly string[] | undefined,
): readonly Gate[] {
  const settings = composition.settings;
  const configured = settings !== undefined;
  try {
    const selected = (names ?? (configured ? ["default"] : [])).map((name, index) =>
      gateValue(
        name,
        configured
          ? "gate name must match ^[a-z][a-z0-9-]{0,63}$"
          : `gates[${index}] must match ^[a-z][a-z0-9-]{0,63}$`,
        configured,
      ),
    );
    // Explicit empty selection never looks up a namespace.
    if (selected.length === 0) return Object.freeze([]);
    const view = settings?.namespace("gates");
    if (view?.kind === "failed") settingsNamespaceFailure(settings!, view);
    const entries = Object.entries(view?.entries ?? {});
    const known = [...new Set(["reviewed", "verified", ...entries.map(([name]) => name).filter(gateWord)])];
    const expanded = new Set<Gate>();
    for (const name of selected) {
      const entry = entries.find(([key]) => key === name)?.[1];
      if (entry === undefined) {
        // The implicit default bundle falls back to the built-in review gate.
        const implicit = configured && names === undefined;
        const word = implicit ? gate("reviewed") : name;
        if (word !== "reviewed" && word !== "verified")
          throw new KeiyakuError("invalid-input", `Unknown gate '${word}'. Known gate names: ${known.join(", ")}`);
        expanded.add(word);
        continue;
      }
      for (const value of bundleGates(name, entry.value)) expanded.add(value);
    }
    return Object.freeze([...expanded]);
  } catch (error) {
    return settingsScopedFailure(error);
  }
}

export function captureLocalContractComposition(input?: KeisOptions): LocalContractCompositionCapture {
  const values = requireInput(input === undefined ? {} : input, "Keis.of input", ["settings"]);
  const settings = values.settings;
  if (settings !== undefined && (settings === null || typeof settings !== "object")) {
    throw new KeiyakuError("invalid-input", "Keis.of settings must be a Settings value");
  }
  return Object.freeze({
    ...(settings === undefined ? {} : { settings: settings as Settings }),
  });
}
