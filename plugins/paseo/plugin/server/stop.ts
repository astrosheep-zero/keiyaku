/**
 * One Stop attempt's honest verdict. Only `stopped` proves the Akuma's current
 * execution settled; local closure does not prove provider retirement.
 * `not-stopped` carries the public evidence's own refusal or
 * unsettled outcome, and `uncertain` admits that no decided answer exists — a
 * timeout or lost receipt never proves either outcome.
 */
export type StopAttempt =
  | Readonly<{ kind: "stopped" }>
  | Readonly<{ kind: "closed-locally" }>
  | Readonly<{ kind: "not-stopped"; message: string }>
  | Readonly<{ kind: "uncertain"; message: string }>;

const settledEvidence = new Set(["killed", "already-killed", "already-stopped"]);

/**
 * One public kill evidence's honest verdict. Only settled evidence proves the
 * provider stopped. Acknowledging local loss must not synthesize cancellation.
 */
export function stopAttempt(evidence: string, akuId: string): StopAttempt {
  if (evidence === "closed-untidy" || evidence === "closed-hung") return { kind: "closed-locally" };
  return settledEvidence.has(evidence)
    ? { kind: "stopped" }
    : { kind: "not-stopped", message: `Keiyaku reported ${evidence} for ${akuId}` };
}

/** Stop one Akuma and return its verdict; transport failure rejects. */
export type Stop = (world: string, akuId: string, signal: AbortSignal) => Promise<StopAttempt>;
