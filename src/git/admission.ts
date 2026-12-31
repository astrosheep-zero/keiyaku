import { encodeValidatedEntry } from "../core/facts/codec.js";
import { foldAppend } from "../core/facts/fold.js";
import type { ContractJournalAppend, Offer, RefOperation, TreeUpdate } from "../core/facts/offer.js";
import { contractJournal, type ContractReadView } from "./observe.js";
import {
  CANDIDATE_PIN_REF_NAMESPACE,
  GIT_FORMAT_PATH,
  publishPrivateState,
  type GitRefAssertion,
  type GitRefUpdate,
  type TreeChange,
  readRef,
  writeBlob,
} from "./repository.js";
import type { GitRepository } from "./process.js";
import type { ContractHead, ContractId, ContractState, JournalEntry } from "../core/facts/types.js";
import {
  contractJournalPath,
  contractJournalPaths,
  contractPhysicalName,
  gitObjectIdForSnapshot,
  mintContractHead,
} from "./identity.js";
import { validPath } from "./tree.js";
import { targetRef } from "./target.js";

type Candidate = Readonly<{
  state: ContractState & Readonly<{ head: ContractHead }>;
  journal: readonly JournalEntry[];
  appended: readonly ReturnType<typeof encodeValidatedEntry>[];
}>;
type Publication = Readonly<{
  kind: "accepted" | "unknown";
  candidates: ReadonlyMap<ContractId, Candidate>;
}>;

export type PublicationFailed = Readonly<{ kind: "publication-failed"; diagnostic: string }>;
export type Admission = Publication | PublicationFailed;

const CONTRACT_JOURNAL_PATH = /^contracts\/(?:active|terminal)\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{60}\.jsonl$/u;

function assertAppendStructure(appends: readonly ContractJournalAppend[]): readonly ContractJournalAppend[] {
  const seen = new Set<ContractId>();
  for (const append of appends) {
    if (!append || typeof append !== "object") throw new Error("invalid contract append");
    const id = append.contractId;
    contractJournalPath(id);
    if (seen.has(id)) throw new Error(`duplicate contract append: ${id}`);
    seen.add(id);
    if (!Array.isArray(append.entries) || append.entries.length === 0) {
      throw new Error(`entries must be a nonempty array: ${id}`);
    }
  }
  return appends;
}

function assertCompanionStructure(
  companions: readonly TreeUpdate[],
  appends: readonly ContractJournalAppend[],
): readonly TreeUpdate[] {
  const reserved = new Set([GIT_FORMAT_PATH, ...appends.flatMap((append) => contractJournalPaths(append.contractId))]);
  const seen = new Set<string>();
  for (const companion of companions) {
    if (!companion || typeof companion !== "object") throw new Error("invalid companion update");
    validPath(companion.path);
    if (!(companion.bytes instanceof Uint8Array))
      throw new Error(`companion bytes must be Uint8Array: ${companion.path}`);
    if (seen.has(companion.path)) throw new Error(`duplicate companion path: ${companion.path}`);
    if (reserved.has(companion.path) || CONTRACT_JOURNAL_PATH.test(companion.path)) {
      throw new Error(`companion path collides with admission-owned path: ${companion.path}`);
    }
    seen.add(companion.path);
  }
  return companions;
}

async function buildOffer(
  repository: GitRepository,
  view: ContractReadView,
  appends: readonly ContractJournalAppend[],
  companions: readonly TreeUpdate[],
): Promise<{
  readonly changes: ReadonlyMap<string, TreeChange>;
  readonly candidates: ReadonlyMap<ContractId, Candidate>;
}> {
  const changes = new Map<string, TreeChange>();
  const candidates = new Map<ContractId, Candidate>();
  const planned = appends.map(({ contractId, entries }) => {
    const current = contractJournal(view.journals, contractId);
    const appended = entries.map(encodeValidatedEntry);
    const validated = appended.map(({ entry }) => entry);
    const state = foldAppend(contractId, current, validated);
    const bytes = Buffer.from(appended.map(({ line }) => line).join(""));
    return { current, appended, state, validated, bytes };
  });

  for (const companion of companions) {
    changes.set(companion.path, {
      oid: await writeBlob(repository, companion.bytes),
      mode: "100644",
      type: "blob",
    });
  }

  for (const { current, appended, state, validated, bytes } of planned) {
    const oid = await writeBlob(repository, current.state === null ? bytes : Buffer.concat([current.bytes, bytes]));
    const destination = contractJournalPath(state.id, state.terminal === null ? "active" : "terminal");
    if (current.state !== null && current.path !== destination) changes.set(current.path, null);
    changes.set(destination, { oid, mode: "100644", type: "blob" });
    candidates.set(state.id, {
      state: { ...state, head: mintContractHead(oid) },
      journal: [...current.entries, ...validated],
      appended,
    });
  }
  return { changes, candidates };
}

async function companionRefUpdates(
  repository: GitRepository,
  target: RefOperation | undefined,
  owner: ContractId,
  refCompanion: GitRefUpdate | undefined,
): Promise<readonly GitRefUpdate[]> {
  if (target === undefined) return refCompanion === undefined ? [] : [refCompanion];
  if (refCompanion !== undefined) throw new Error("ref companion cannot accompany target placement");
  const newOid = gitObjectIdForSnapshot(target.newOid);
  const updates: GitRefUpdate[] = [
    { ref: targetRef(target.target), newOid, expectedOid: gitObjectIdForSnapshot(target.expectedOid) },
  ];
  if (typeof target.target !== "string") {
    const ref = `${CANDIDATE_PIN_REF_NAMESPACE}/${contractPhysicalName(owner)}`;
    updates.push({ ref, newOid, expectedOid: await readRef(repository, ref) });
  }
  return updates;
}

export async function admit(
  repository: GitRepository,
  offer: Offer,
  view: ContractReadView,
  assertions: readonly GitRefAssertion[] = [],
  refCompanion?: GitRefUpdate,
): Promise<Admission> {
  if (!Array.isArray(offer.facts) || offer.facts.length === 0) {
    throw new Error("facts must be a nonempty array");
  }

  const appends = assertAppendStructure(offer.facts);
  const companions = assertCompanionStructure(offer.companions ?? [], appends);
  const { target } = offer;
  const { changes, candidates } = await buildOffer(repository, view, appends, companions);
  const updates = await companionRefUpdates(repository, target, appends[0]!.contractId, refCompanion);
  const publication = await publishPrivateState(repository, view.epoch, changes, { updates, assertions });
  if (publication.kind !== "non-published") {
    return { kind: publication.kind === "published" ? "accepted" : "unknown", candidates };
  }
  return {
    kind: "publication-failed",
    diagnostic: publication.error instanceof Error ? publication.error.message : String(publication.error),
  };
}
