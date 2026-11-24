import { KeiyakuError, errorCategory } from "../errors.js";
import type { AkumaId } from "./identity.js";
import type { AkumaTellResult } from "./selection-observation.js";
import type { KillEvidence } from "./heart/facts.js";

export function withTellFailureReceipt(
  reason: unknown,
  tell: AkumaTellResult,
  signal?: AbortSignal,
  cause = reason,
): KeiyakuError {
  return new KeiyakuError(errorCategory(reason, signal), cause instanceof Error ? cause.message : String(cause), {
    ...(reason instanceof KeiyakuError ? { outcome: reason.outcome, spawn: reason.spawn } : {}),
    cause,
    tell,
  });
}
export type KillAdmission = Readonly<{ id: AkumaId; outcome: KillEvidence | "stop-admitted" }>;

declare module "../errors.js" {
  interface KeiyakuError {
    readonly kill?: readonly KillAdmission[];
    readonly frozenWorkdir?: Readonly<{ id: AkumaId; cwd: string }>;
    readonly id?: AkumaId;
    readonly diagnostic?: string;
    readonly answer?: string;
  }
  interface KeiyakuErrorOptions extends Pick<KeiyakuError, "kill" | "frozenWorkdir" | "id" | "diagnostic" | "answer"> {}
}

export function akumaKillError(reason: unknown, members: readonly KillAdmission[], signal?: AbortSignal): KeiyakuError {
  return new KeiyakuError(errorCategory(reason, signal), reason instanceof Error ? reason.message : String(reason), {
    code: "akuma-kill",
    cause: reason,
    kill: Object.freeze(members.map((member) => Object.freeze({ ...member }))),
  });
}
export function akumaNotBornError(id: AkumaId): KeiyakuError {
  return new KeiyakuError("internal", `Akuma ${id} is not born`, { code: "akuma-not-born", id });
}
export function akumaWorkdirMissingError(
  id: AkumaId,
  cwd: string,
  options?: ErrorOptions,
  executableDiagnostic?: string,
): KeiyakuError {
  return new KeiyakuError(
    "internal",
    `Cannot wake ${id}: frozen execution directory ${cwd} no longer exists` +
      (executableDiagnostic === undefined ? "" : `; ${executableDiagnostic}`) +
      "; an accepted or abandoned Contract may have retired the worktree. Spawn a fresh Akuma in a live workdir.",
    { ...options, code: "akuma-workdir-missing", frozenWorkdir: { id, cwd } },
  );
}
export function akumaProviderError(diagnostic: string): KeiyakuError {
  return new KeiyakuError("internal", diagnostic, { code: "akuma-provider", diagnostic });
}
export function akumaObservationError(id: AkumaId, diagnostic: string): KeiyakuError {
  return new KeiyakuError("internal", `Akuma ${id} observation failed: ${diagnostic}`, {
    code: "akuma-observation",
    id,
    diagnostic,
  });
}
