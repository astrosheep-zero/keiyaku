import { authorityCorruptionError } from "../core/facts/errors.js";
import { isKeiyakuError } from "../errors.js";
import { createHash } from "node:crypto";
import { contractId, type ContractId } from "../core/facts/types.js";
import { parseAkumaId, type AkumaId } from "../akuma/identity.js";
import {
  appendPrivateStateSeatClose,
  confirmPrivateStatePublication,
  mergePrivateStateSeatClose,
  privateStateSeatCloseLag,
  withPrivateStatePublicationSeat,
  type PrivateStateSeatCloseLag,
  type PrivateStateSeatOutcome,
} from "../git/private-state-seat.js";
import {
  GIT_FORMAT_BYTES,
  GIT_FORMAT_PATH,
  GIT_REF,
  updateGitTree,
  updateRefsAtomically,
  writeBlob,
  writeStateCommit,
  type GitSnapshot,
  type TreeChange,
} from "../git/repository.js";
import type { GitRepository } from "../git/process.js";
import type { TreeEntry } from "../git/tree.js";
import {
  readRef,
  withGitDecodeChannel,
  withGitReadObservation,
  withGitTargetedReadObservation,
  type GitObjectResult,
  type GitReadObservation,
} from "../git/read-observation.js";
import { NO_DISPATCH_ASSOCIATION, type DispatchAssociation } from "../akuma/dispatch-association.js";

const DISPATCH_ROOT = "dispatch";
const DISPATCH_PREFIX = `${DISPATCH_ROOT}/`;
const DISPATCH_SUFFIX = ".json";

export type Dispatch = Readonly<{
  akumaId: AkumaId;
  contractId: ContractId;
  dispatchedAt: string;
}>;

export type DispatchFailure =
  | Readonly<{ kind: "conflict"; current: Dispatch }>
  | Readonly<{ kind: "publication-failed"; diagnostic: string }>;

type DispatchPublication = Readonly<
  ({ kind: "dispatched"; dispatch: Dispatch } | { kind: "failed"; failure: DispatchFailure }) & {
    seatClose?: readonly PrivateStateSeatCloseLag[];
  }
>;

function pathFor(akumaId: AkumaId): string {
  return `${DISPATCH_PREFIX}${createHash("sha256").update(akumaId).digest("hex")}${DISPATCH_SUFFIX}`;
}

function bytesFor(dispatch: Dispatch): Uint8Array {
  return Buffer.from(`${JSON.stringify(dispatch)}\n`);
}

function corruption(message: string, cause?: unknown): never {
  throw authorityCorruptionError(message, cause === undefined ? {} : { cause });
}

function decode(path: string, bytes: Uint8Array): Dispatch {
  let value: unknown;
  try {
    const text = Buffer.from(bytes).toString("utf8");
    if (!text.endsWith("\n") || text.slice(0, -1).includes("\n")) {
      corruption(`Dispatch is not one canonical JSON line: ${path}`);
    }
    value = JSON.parse(text);
  } catch (error) {
    if (isKeiyakuError(error, "authority-corruption")) throw error;
    return corruption(`invalid Dispatch JSON: ${path}`, error);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    corruption(`Dispatch must be an object: ${path}`);
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 3 || keys.some((key) => !["akumaId", "contractId", "dispatchedAt"].includes(key))) {
    corruption(`Dispatch has invalid fields: ${path}`);
  }
  if (
    typeof record.akumaId !== "string" ||
    typeof record.contractId !== "string" ||
    typeof record.dispatchedAt !== "string"
  ) {
    corruption(`Dispatch has invalid values: ${path}`);
  }
  let akumaId: AkumaId;
  let owner: ContractId;
  try {
    akumaId = parseAkumaId(record.akumaId).id;
    owner = contractId(record.contractId);
  } catch (error) {
    return corruption(`Dispatch identity is invalid: ${path}`, error);
  }
  const timestamp = new Date(record.dispatchedAt);
  if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== record.dispatchedAt) {
    corruption(`Dispatch timestamp is invalid: ${path}`);
  }
  const dispatch: Dispatch = { akumaId, contractId: owner, dispatchedAt: record.dispatchedAt };
  if (pathFor(akumaId) !== path) corruption(`Dispatch path does not match akumaId: ${path}`);
  if (!Buffer.from(bytesFor(dispatch)).equals(Buffer.from(bytes))) {
    corruption(`Dispatch bytes are not canonical: ${path}`);
  }
  return dispatch;
}

function assertDispatchRoot(paths: GitSnapshot["paths"]): void {
  const root = paths.get(DISPATCH_ROOT);
  if (root !== undefined && root.type !== "tree") corruption(`Dispatch authority root is not a tree: ${DISPATCH_ROOT}`);
}

function readObjectsAt(observation: GitReadObservation, entries: Iterable<TreeEntry | undefined>) {
  observation.repository.signal?.throwIfAborted();
  return observation.readObjects(Array.from(entries).flatMap((entry) => (entry?.type === "blob" ? [entry.oid] : [])));
}

function dispatchAt(path: string, entry: TreeEntry, objects: ReadonlyMap<string, GitObjectResult>): Dispatch {
  if (!path.endsWith(DISPATCH_SUFFIX)) corruption(`unexpected Dispatch authority path: ${path}`);
  if (entry.type !== "blob") corruption(`Dispatch path is not a blob: ${path}`);
  const object = objects.get(entry.oid)!;
  if (object.kind === "missing") corruption(`missing Dispatch Git object: ${path}`);
  if (object.type !== "blob") corruption(`Dispatch Git object is ${object.type}, not a blob: ${path}`);
  return decode(path, object.bytes);
}

function readDispatchSlot(repository: GitRepository, path: string) {
  return withGitDecodeChannel(repository, (channel) =>
    withGitTargetedReadObservation(repository, channel, { paths: [path] }, async (observation) => {
      const { snapshot } = observation;
      assertDispatchRoot(snapshot.paths);
      const entry = snapshot.paths.get(path);
      const objects = await readObjectsAt(observation, [entry]);
      observation.repository.signal?.throwIfAborted();
      return { snapshot, dispatch: entry === undefined ? null : dispatchAt(path, entry, objects) };
    }),
  );
}

export async function readDispatch(repository: GitRepository, value: AkumaId): Promise<Dispatch | null> {
  return (await readDispatchSlot(repository, pathFor(parseAkumaId(value).id))).dispatch;
}

export type DispatchPartial = Readonly<{
  kind: "partial";
  count: number;
  category: "authority-corruption";
  diagnostic: string;
}>;
export type DispatchProjection = Readonly<{ facts: readonly Dispatch[]; partial?: DispatchPartial }>;

async function projectDispatchesAt(observation: GitReadObservation, strict: boolean): Promise<DispatchProjection> {
  assertDispatchRoot(observation.snapshot.paths);
  const entries = await observation.readDirectory(DISPATCH_ROOT);
  const objects = await readObjectsAt(observation, entries.values());
  observation.repository.signal?.throwIfAborted();
  const facts: Dispatch[] = [];
  let count = 0;
  let example: string | undefined;
  for (const [name, entry] of entries) {
    try {
      facts.push(dispatchAt(`${DISPATCH_PREFIX}${name}`, entry, objects));
    } catch (error) {
      if (strict || !isKeiyakuError(error, "authority-corruption")) throw error;
      // The immutable Git directory supplies a deterministic entry order.
      count++;
      example ??= error.message.length <= 240 ? error.message : `${error.message.slice(0, 237)}...`;
    }
  }
  facts.sort((left, right) => Buffer.compare(Buffer.from(left.akumaId), Buffer.from(right.akumaId)));
  return {
    facts,
    ...(example === undefined
      ? {}
      : { partial: { kind: "partial", count, category: "authority-corruption", diagnostic: example } }),
  };
}

/** Optional complete-source enrichment; only independently proved bad slots are skipped. */
export function observeDispatchesAt(observation: GitReadObservation): Promise<DispatchProjection> {
  return projectDispatchesAt(observation, false);
}

export async function readDispatchesAt(observation: GitReadObservation): Promise<readonly Dispatch[]> {
  return (await projectDispatchesAt(observation, true)).facts;
}

export async function readDispatches(repository: GitRepository): Promise<readonly Dispatch[]> {
  return await withGitDecodeChannel(repository, (channel) =>
    withGitReadObservation(repository, channel, readDispatchesAt),
  );
}

function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Let the shared seat compose the refusal and any independent close failure before projection.
class DispatchPublicationRefusal extends Error {
  constructor(
    readonly failure: DispatchFailure,
    options?: ErrorOptions,
  ) {
    super(
      failure.kind === "conflict"
        ? `Dispatch ${failure.current.akumaId} already belongs to ${failure.current.contractId}`
        : failure.diagnostic,
      options,
    );
  }
}

function refusedPublication(error: unknown): DispatchPublication {
  if (!(error instanceof Error)) throw error;
  const refusal = error instanceof DispatchPublicationRefusal ? error : error.cause;
  if (!(refusal instanceof DispatchPublicationRefusal)) throw error;
  if (refusal.failure.kind === "publication-failed")
    return { kind: "failed", failure: { kind: "publication-failed", diagnostic: error.message } };
  return {
    kind: "failed",
    failure: refusal.failure,
    ...("retirement" in error ? { seatClose: [privateStateSeatCloseLag(error.retirement)] } : {}),
  };
}

function dispatchPublicationWithSeatClose(
  outcome: Promise<PrivateStateSeatOutcome<DispatchPublication>>,
): Promise<DispatchPublication> {
  return outcome.then(
    (result) =>
      mergePrivateStateSeatClose(result, (value, closeLag) => {
        if (value.kind !== "dispatched") throw new Error(closeLag.diagnostic);
        return { ...value, seatClose: appendPrivateStateSeatClose(value.seatClose, closeLag) };
      }),
    refusedPublication,
  );
}

export async function publishDispatch(
  input: Readonly<{
    repository: GitRepository;
    akumaId: AkumaId;
    contractId: ContractId;
    callerWait?: true;
  }>,
): Promise<DispatchPublication> {
  const akumaId = parseAkumaId(input.akumaId).id;
  const owner = contractId(input.contractId);
  const intended: Dispatch = { akumaId, contractId: owner, dispatchedAt: new Date().toISOString() };
  const path = pathFor(akumaId);
  return await dispatchPublicationWithSeatClose(
    withPrivateStatePublicationSeat<DispatchPublication>(
      input.repository,
      async (seat) => {
        const { snapshot, dispatch: current } = await readDispatchSlot(input.repository, path);
        if (current !== null) {
          if (current.contractId !== owner) throw new DispatchPublicationRefusal({ kind: "conflict", current });
          confirmPrivateStatePublication(seat);
          return { kind: "dispatched", dispatch: current };
        }

        const changes = new Map<string, TreeChange>();
        if (snapshot.commit === null) {
          changes.set(GIT_FORMAT_PATH, { oid: await writeBlob(input.repository, GIT_FORMAT_BYTES) });
        }
        changes.set(path, { oid: await writeBlob(input.repository, bytesFor(intended)) });
        const tree = await updateGitTree(input.repository, snapshot.tree, changes);
        const commit = await writeStateCommit({
          repository: input.repository,
          tree,
          parent: snapshot.commit,
          message: `dispatch ${akumaId}`,
          at: intended.dispatchedAt,
        });
        const publication = await updateRefsAtomically(input.repository, [
          {
            ref: GIT_REF,
            newOid: commit,
            expectedOid: snapshot.commit,
          },
        ]);
        if (publication.kind === "non-published") {
          throw new DispatchPublicationRefusal(
            { kind: "publication-failed", diagnostic: diagnostic(publication.error) },
            { cause: publication.error },
          );
        }
        if (publication.kind === "unknown") {
          const message = "Dispatch publication outcome is unknown";
          try {
            // Only the exact offered commit proves the whole transaction without decoding a replacement object.
            const recovery = { ...input.repository, signal: AbortSignal.timeout(5_000) };
            if ((await readRef(recovery, GIT_REF)) === commit) {
              confirmPrivateStatePublication(seat);
              return { kind: "dispatched", dispatch: intended };
            }
          } catch (error) {
            throw new DispatchPublicationRefusal(
              {
                kind: "publication-failed",
                diagnostic: `${message}; exact ref read-back failed: ${diagnostic(error)}`,
              },
              { cause: error },
            );
          }
          throw new DispatchPublicationRefusal({ kind: "publication-failed", diagnostic: message });
        }
        confirmPrivateStatePublication(seat);
        return { kind: "dispatched", dispatch: intended };
      },
      input.callerWait === true ? { timeoutMs: null } : undefined,
    ),
  );
}

/** Read selected associations in one targeted observation, isolating per-identity decoding failures. */
export async function observeDispatchAssociations(
  repository: GitRepository | undefined,
  akuIds: readonly AkumaId[],
): Promise<ReadonlyMap<AkumaId, DispatchAssociation>> {
  const requested = [...new Set(akuIds.map((akumaId) => parseAkumaId(akumaId).id))];
  const associations = new Map<AkumaId, DispatchAssociation>(
    requested.map((akumaId) => [akumaId, NO_DISPATCH_ASSOCIATION]),
  );
  if (repository === undefined || requested.length === 0) return associations;
  try {
    await withGitDecodeChannel(repository, (channel) =>
      withGitTargetedReadObservation(repository, channel, { paths: requested.map(pathFor) }, async (observation) => {
        const { paths } = observation.snapshot;
        assertDispatchRoot(paths);
        const entries = requested.map((akumaId) => {
          const path = pathFor(akumaId);
          return [akumaId, path, paths.get(path)] as const;
        });
        const objects = await readObjectsAt(
          observation,
          entries.map(([, , entry]) => entry),
        );
        observation.repository.signal?.throwIfAborted();
        for (const [akumaId, path, entry] of entries) {
          if (entry === undefined) continue;
          try {
            associations.set(akumaId, { kind: "associated", contractId: dispatchAt(path, entry, objects).contractId });
          } catch (error) {
            if (!isKeiyakuError(error, "authority-corruption")) throw error;
            associations.set(akumaId, { kind: "failed", diagnostic: error.message });
          }
        }
      }),
    );
  } catch (error) {
    if (repository.signal?.aborted) throw error;
    const message = diagnostic(error);
    for (const akumaId of requested) associations.set(akumaId, { kind: "failed", diagnostic: message });
  }
  return associations;
}
