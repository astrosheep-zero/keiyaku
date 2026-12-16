import type { DatabaseSync } from "node:sqlite";
import {
  surveillanceFactSchema,
  type SurveillanceAudience,
  type SurveillanceFact,
  heartCorruptionError,
} from "./facts.js";

export function observeSurveillance(heart: DatabaseSync, excluding?: readonly string[]): SurveillanceAudience {
  try {
    return { kind: "known", owners: surveillanceAudience(heart, excluding) };
  } catch (error) {
    return { kind: "unavailable", diagnostic: error instanceof Error ? error.message : String(error) };
  }
}

function insertSurveillanceFact(heart: DatabaseSync, owner: string, off: boolean, at: string): void {
  const sequence = Number(heart.prepare("INSERT INTO timeline(kind) VALUES ('surveillance')").run().lastInsertRowid);
  heart
    .prepare(`INSERT INTO surveillance (sequence, owner, binding_frontier, at) VALUES (?, ?, ?, ?)`)
    .run(sequence, owner, off ? 0 : null, at);
}

function surveillanceAudience(heart: DatabaseSync, excluding: readonly string[] = []): readonly string[] {
  return heart
    .prepare(
      `SELECT s.owner FROM surveillance s
      WHERE s.binding_frontier IS NULL
        AND s.sequence = (SELECT MAX(sequence) FROM surveillance WHERE owner = s.owner)
        AND s.owner <> ''
      ORDER BY s.owner`,
    )
    .all()
    .map(({ owner }) => owner as string)
    .filter((owner) => !excluding.includes(owner));
}

export function changeSurveillanceFact(
  heart: DatabaseSync,
  owner: string | undefined,
  off: boolean,
  at = new Date().toISOString(),
): boolean {
  if (!owner?.trim()) return false;
  const standing =
    heart.prepare(`SELECT binding_frontier FROM surveillance WHERE owner = ? ORDER BY sequence DESC LIMIT 1`).get(owner)
      ?.binding_frontier === null;
  const changed = off ? standing : !standing;
  if (changed) insertSurveillanceFact(heart, owner, off, at);
  return changed;
}

export function surveillanceFactsAt(heart: DatabaseSync, sequences: string): readonly SurveillanceFact[] {
  return heart
    .prepare(
      `SELECT sequence, owner, binding_frontier IS NOT NULL AS off, at
      FROM surveillance WHERE sequence IN (SELECT value FROM json_each(?))`,
    )
    .all(sequences)
    .map(({ sequence, owner, off, at }) => {
      const fact = surveillanceFactSchema.safeParse({ kind: "surveillance", sequence, owner, off: off === 1, at });
      if (!fact.success)
        throw heartCorruptionError(`Invalid surveillance fact ${String(sequence)}`, { cause: fact.error });
      return fact.data;
    });
}
