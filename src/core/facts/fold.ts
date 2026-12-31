import { authorityCorruptionError } from "./errors.js";
import type { ArcEntry, AttestationEntry, ContractTerms, ContractState, BindEntry, JournalEntry } from "./types.js";
import { sameTarget } from "./types.js";
import { gatesSatisfied } from "./gate.js";

function foldError(message: string): never {
  throw authorityCorruptionError(`invalid journal fold: ${message}`);
}

function cloneTerms(terms: ContractTerms): ContractTerms {
  return {
    document: { ...terms.document },
    segments: [...terms.segments],
    gates: [...terms.gates],
    requirements: Object.fromEntries(
      Object.entries(terms.requirements).map(([gate, requirements]) => [gate, [...requirements]]),
    ),
    after: [...terms.after],
  };
}

function stateFromBind(
  id: ContractState["id"],
  head: ContractState["head"],
  bind: BindEntry,
  attestations: AttestationEntry[],
): ContractState {
  if (bind.contract !== id) foldError(`entry belongs to ${bind.contract}, not ${id}`);
  return {
    id,
    head,
    coordinates: { ...bind.data.coordinates },
    terms: cloneTerms(bind.data.terms),
    delivery: null,
    currentIntegration: null,
    attestations,
    terminal: null,
  };
}

function requireActive(state: ContractState, entry: JournalEntry): void {
  if (state.terminal !== null) foldError(`terminal contract cannot accept ${entry.kind}`);
}

function foldArc(state: ContractState, entry: ArcEntry): ContractState {
  const expectedSequence = (state.currentArc?.data.seq ?? 0) + 1;
  if (entry.data.seq !== expectedSequence) {
    foldError(`arc sequence must be ${expectedSequence}`);
  }
  return { ...state, currentArc: entry };
}

function foldEntry(state: ContractState, entry: JournalEntry, attestations: AttestationEntry[]): ContractState {
  if (entry.contract !== state.id) foldError(`entry belongs to ${entry.contract}, not ${state.id}`);
  requireActive(state, entry);

  switch (entry.kind) {
    case "bind":
      foldError("bind may appear only once");
    case "amend": {
      const nextTarget = entry.data.target;
      if (nextTarget === null) {
        const { target: previous, ...rest } = state.coordinates;
        return {
          ...state,
          terms: cloneTerms(entry.data),
          ...(previous === undefined ? {} : { coordinates: rest, targetRevision: entry.entry }),
        };
      }
      return {
        ...state,
        terms: cloneTerms(entry.data),
        ...(nextTarget === undefined || sameTarget(state.coordinates.target, nextTarget)
          ? {}
          : { coordinates: { ...state.coordinates, target: nextTarget }, targetRevision: entry.entry }),
      };
    }
    case "deliver":
      return { ...state, delivery: entry, currentIntegration: { ...entry.data.integration } };
    case "reintegrated":
      if (state.delivery === null) foldError("reintegrated requires a deliver");
      return {
        ...state,
        currentIntegration: {
          predecessor: entry.data.predecessor,
          snapshot: entry.data.snapshot,
          changeId: state.delivery.data.integration.changeId,
        },
      };
    case "attestation":
      attestations.push(entry);
      return { ...state, attestations };
    case "claimed":
      if (state.delivery === null) foldError("claimed requires a deliver");
      if (entry.data.delivery !== state.delivery.entry) foldError("claimed must name the current deliver");
      if (!gatesSatisfied(state)) foldError("claimed gates are not satisfied");
      return { ...state, terminal: entry };
    case "arc":
      return foldArc(state, entry);
    case "abandoned":
      return { ...state, terminal: entry };
  }
}

export function foldAppend(
  id: ContractState["id"],
  prior: Readonly<{ state: ContractState | null; entries: readonly JournalEntry[] }>,
  entries: readonly JournalEntry[],
): ContractState {
  const seen = new Set(prior.entries.map(({ entry }) => entry));
  const attestations = [...(prior.state?.attestations ?? [])];
  let state = prior.state;
  for (const entry of entries) {
    if (seen.has(entry.entry)) foldError(`duplicate entry ${entry.entry}`);
    seen.add(entry.entry);
    if (state !== null) state = foldEntry(state, entry, attestations);
    else if (entry.kind === "bind") state = stateFromBind(id, null, entry, attestations);
    else foldError("journal must begin with bind");
  }
  if (state === null) foldError("journal must begin with bind");
  return state;
}

export function foldJournal(
  id: ContractState["id"],
  entries: readonly JournalEntry[],
  head: ContractState["head"] = null,
): ContractState {
  return { ...foldAppend(id, { state: null, entries: [] }, entries), head };
}
